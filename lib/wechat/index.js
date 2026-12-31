/**
 * 企业微信推送 —— 每次 DSH 启动/重启（含升级后重启）把带 token 的远程登录链接
 * 推送到企业微信群机器人。
 *
 * 三条约束：
 *   1. 登录链接只在**内存**里流转，绝不写日志、不落盘、不在任何路由响应里回显；
 *      webhook key 同理（状态接口只返回固定掩码）。
 *   2. 启动推送每次宿主进程只自动尝试一次；抓不到链接时不标记已推送，
 *      由 loader await 后的兜底收集（以及测试接口的主动收集）补上。
 *   3. 任何失败原因写状态文件前都要脱敏（`key=` / `token=` 值 → `***`）并截断到 200 字符。
 *
 * 落盘物（目录 0700，文件 0600，原子写）：
 *   <HOME_DIR>/wechat.json        配置 `{ webhookUrl, enabled }`
 *   <HOME_DIR>/wechat-state.json  最近一次推送 `{ ok, at, trigger, error }`
 *
 * HOME_DIR 默认 `~/.dsh-restart-autostart`；测试隔离用 `DSH_RESTART_AUTOSTART_HOME`。
 *
 * @module dsh-restart-autostart/wechat
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { localVersion } from '../upgrade/version.js';

/** 配置与状态接口对外展示的固定掩码。 */
export const WEBHOOK_MASK = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=****';

const WEBHOOK_HOST = 'qyapi.weixin.qq.com';
const WEBHOOK_PATH = '/cgi-bin/webhook/send';
const KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

const DEFAULT_STARTUP_DELAY_MS = 500;
const DEFAULT_FALLBACK_RETRY_MS = 1000;
const DEFAULT_MAX_FALLBACK_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [2000, 5000];
const DEFAULT_TEST_RETRY_DELAYS_MS = [1000, 2000];
const DEFAULT_TIMEOUT_MS = 8000;
const ERROR_MAX_LENGTH = 200;

/** 匹配 URL query 里的 key/token 值，用于错误信息脱敏。 */
const SENSITIVE_PARAM_RE = /([?&](?:key|token)=)[^&\s"'<>]+/g;

/**
 * 配置根目录。
 * 环境变量只作测试/排障隔离用；生产环境不设置时使用 `~/.dsh-restart-autostart`。
 * @returns 绝对路径。
 */
export function resolveHomeDir() {
  const override = process.env.DSH_RESTART_AUTOSTART_HOME;
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override);
  return path.join(os.homedir(), '.dsh-restart-autostart');
}

/**
 * 校验企业微信群机器人 Webhook 地址。
 *
 * 只接受 `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<key>`；
 * 错误信息一律为固定中文提示，绝不回显输入里的 key。
 * @param raw - 待校验的地址。
 * @returns `{ ok: true, value }` 或 `{ ok: false, error }`。
 */
export function validateWebhookUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Webhook 地址必须是字符串' };
  const value = raw.trim();
  if (value === '') return { ok: false, error: 'Webhook 地址不能为空' };

  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'Webhook 地址格式不正确' };
  }

  if (url.protocol !== 'https:') return { ok: false, error: 'Webhook 地址必须使用 https://' };
  if (url.username !== '' || url.password !== '') {
    return { ok: false, error: 'Webhook 地址不能包含用户名或密码' };
  }
  if (url.port !== '') return { ok: false, error: 'Webhook 地址不能指定端口' };
  if (url.hostname !== WEBHOOK_HOST) {
    return { ok: false, error: 'Webhook 地址必须指向 qyapi.weixin.qq.com' };
  }
  if (url.pathname !== WEBHOOK_PATH) {
    return { ok: false, error: 'Webhook 地址路径必须为 /cgi-bin/webhook/send' };
  }
  if (url.hash !== '') return { ok: false, error: 'Webhook 地址不能包含锚点片段' };

  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'key') {
    return { ok: false, error: 'Webhook 地址只能包含一个 key 参数' };
  }
  const key = url.searchParams.get('key') ?? '';
  if (!KEY_RE.test(key)) {
    return { ok: false, error: 'Webhook 地址中的 key 缺失或格式不正确' };
  }
  return { ok: true, value: url.href };
}

/**
 * 脱敏并截断错误信息。
 * @param input - 原始文本。
 * @param secrets - 已知敏感值（webhook key / 登录 token），可选。
 * @returns 替换 query 中 key/token 值并截断到 200 字符以内的文本。
 */
export function redactSensitive(input, secrets = []) {
  let text = String(input ?? '');
  text = text.replace(SENSITIVE_PARAM_RE, '$1***');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 3) text = text.split(secret).join('***');
  }
  return text.length > ERROR_MAX_LENGTH ? text.slice(0, ERROR_MAX_LENGTH) : text;
}

// ── 落盘工具 ──────────────────────────────────────────────────────────────────

function configFileOf(homeDir) {
  return path.join(homeDir, 'wechat.json');
}

function stateFileOf(homeDir) {
  return path.join(homeDir, 'wechat-state.json');
}

/** 确保目录存在并收紧到 0700（仅在真正写入时调用）。 */
function ensureHomeDir(homeDir) {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(homeDir, 0o700);
  } catch {
    // 某些文件系统不支持 chmod，忽略。
  }
}

let tmpSeq = 0;

/** 原子写入：先写同目录临时文件并 chmod，再 rename 覆盖。 */
function atomicWrite(file, content, mode) {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${tmpSeq++}`,
  );
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, mode);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 忽略清理失败。
    }
    throw error;
  }
}

/** 读配置；缺失/损坏/字段非法时安全降级为未配置。 */
function readConfigFile(homeDir) {
  const fallback = { webhookUrl: '', enabled: true };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(configFileOf(homeDir), 'utf8'));
  } catch {
    return fallback;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return fallback;
  let webhookUrl = '';
  if (typeof data.webhookUrl === 'string' && data.webhookUrl !== '') {
    const checked = validateWebhookUrl(data.webhookUrl);
    if (checked.ok) webhookUrl = checked.value;
  }
  const enabled = typeof data.enabled === 'boolean' ? data.enabled : true;
  return { webhookUrl, enabled };
}

function writeConfigFile(homeDir, config) {
  ensureHomeDir(homeDir);
  atomicWrite(
    configFileOf(homeDir),
    `${JSON.stringify({ webhookUrl: config.webhookUrl, enabled: config.enabled }, null, 2)}\n`,
    0o600,
  );
}

/** 读最近推送状态；缺失/损坏/形状不对时返回 null。 */
function readStateFile(homeDir) {
  try {
    const data = JSON.parse(fs.readFileSync(stateFileOf(homeDir), 'utf8'));
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
    if (typeof data.ok !== 'boolean') return null;
    if (typeof data.at !== 'string' || Number.isNaN(Date.parse(data.at))) return null;
    if (data.trigger !== 'startup' && data.trigger !== 'test') return null;
    if (!(data.error === null || typeof data.error === 'string')) return null;
    return { ok: data.ok, at: data.at, trigger: data.trigger, error: data.error };
  } catch {
    return null;
  }
}

function writeStateFile(homeDir, record) {
  ensureHomeDir(homeDir);
  atomicWrite(stateFileOf(homeDir), `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

// ── 登录链接与消息工具 ─────────────────────────────────────────────────────────

/**
 * 从 entries 中选出带唯一非空 token query 参数的入口 URL。
 * 与 DSH 认证插件筛选登录链接的规则一致。
 */
function extractTokenEntry(entries) {
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || typeof entry.url !== 'string') continue;
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    const tokens = url.searchParams.getAll('token');
    if (tokens.length === 1 && tokens[0] !== '') return entry.url;
  }
  return null;
}

function keyOfWebhook(webhookUrl) {
  try {
    return new URL(webhookUrl).searchParams.get('key') ?? '';
  } catch {
    return '';
  }
}

function tokenOfLink(link) {
  if (typeof link !== 'string') return '';
  try {
    return new URL(link).searchParams.get('token') ?? '';
  } catch {
    return '';
  }
}

/** 把时间转成北京时间可读格式（UTC+8，避免依赖运行环境 locale）。 */
function formatBeijingTime(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return `${shifted.toISOString().slice(0, 19).replace('T', ' ')}（北京时间）`;
}

/**
 * 构造企业微信 text 消息内容。
 * @param link - 当前登录链接（只出现在消息体内）。
 * @param trigger - `'startup'` 或 `'test'`。
 * @param version - DSH 版本字符串或 null。
 * @param date - 发送时间。
 */
function buildMessageContent(link, trigger, version, date) {
  const isTest = trigger === 'test';
  const title = isTest ? '【DSH 远程连接通知（测试）】' : '【DSH 远程连接通知】';
  const intro = isTest
    ? '这是一条测试消息，用于验证企业微信群机器人配置是否可用。当前远程连接登录链接（重启后有效）：'
    : 'DSH 已启动，以下为当前远程连接登录链接（重启后有效）：';
  return [
    title,
    intro,
    link,
    `DSH 版本：${version === null || version === undefined || version === '' ? '未知' : version}`,
    `发送时间：${formatBeijingTime(date)}`,
  ].join('\n');
}

// ── 服务工厂 ──────────────────────────────────────────────────────────────────

/**
 * 创建一个企业微信推送服务实例，并立刻挂上监听/兜底收集（不用再单独 start）。
 *
 * 所有外部依赖都可注入，便于测试互不污染：
 * @param ctx - cordis 宿主上下文；可为极简桩（缺 on/emit/get 时自动跳过）。
 * @param options - `{ homeDir, fetch, logger, now, version, startupDelayMs,
 *   fallbackRetryMs, maxFallbackAttempts, retryDelaysMs, testRetryDelaysMs, timeoutMs }`。
 * @returns 服务对象：`{ status, updateConfig, sendTest, dispose }`。
 */
export function createWechatService(ctx, options = {}) {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const logger = options.logger ?? console;
  const nowOption = typeof options.now === 'function' ? options.now : () => new Date();
  const getVersion = typeof options.version === 'function'
    ? options.version
    : options.version !== undefined
      ? () => options.version
      : () => localVersion();

  const toPositiveNumber = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
  };
  const startupDelayMs = toPositiveNumber(options.startupDelayMs, DEFAULT_STARTUP_DELAY_MS);
  const fallbackRetryMs = toPositiveNumber(options.fallbackRetryMs, DEFAULT_FALLBACK_RETRY_MS);
  const maxFallbackAttempts = toPositiveNumber(options.maxFallbackAttempts, DEFAULT_MAX_FALLBACK_ATTEMPTS);
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
  const testRetryDelaysMs = Array.isArray(options.testRetryDelaysMs)
    ? options.testRetryDelaysMs
    : DEFAULT_TEST_RETRY_DELAYS_MS;
  const timeoutMs = toPositiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS);

  let config = readConfigFile(homeDir);
  /** 当前登录链接：只在内存里，绝不落盘/打印。 */
  let loginUrl = null;
  /** 本次宿主进程是否已自动发起过启动推送（无论成败都只自动推一次）。 */
  let autoAttempted = false;
  let autoCheckActive = false;
  /** 测试接口主动收集链接时暂时抑制自动推送调度，避免测试消息顺带触发启动推送。 */
  let suppressAutoSchedule = false;
  let disposed = false;
  let offEntryUrl = null;
  let pushTimer = null;
  let fallbackTimer = null;
  let fallbackAttempts = 0;

  const timers = new Set();
  const lifetime = new AbortController();

  // ── 小工具 ────────────────────────────────────────────────────────────────

  function currentDate() {
    try {
      const value = nowOption();
      const date = value instanceof Date ? value : new Date(value);
      return Number.isNaN(date.getTime()) ? new Date() : date;
    } catch {
      return new Date();
    }
  }

  function currentVersion() {
    try {
      const value = getVersion();
      return typeof value === 'string' && value !== '' ? value : null;
    } catch {
      return null;
    }
  }

  function logInfo(message) {
    try {
      const fn = typeof logger.log === 'function' ? logger.log : logger.info;
      if (typeof fn === 'function') fn.call(logger, message);
    } catch {
      // 日志失败不影响推送。
    }
  }

  function logWarn(message) {
    try {
      const fn = typeof logger.warn === 'function' ? logger.warn : logger.log;
      if (typeof fn === 'function') fn.call(logger, message);
    } catch {
      // 日志失败不影响推送。
    }
  }

  function clearHandle(handle) {
    if (handle !== null && handle !== undefined) {
      clearTimeout(handle);
      timers.delete(handle);
    }
  }

  function scheduleTimer(fn, ms) {
    if (disposed) return null;
    const handle = setTimeout(() => {
      timers.delete(handle);
      if (!disposed) fn();
    }, ms);
    timers.add(handle);
    return handle;
  }

  function sleep(ms) {
    if (disposed || lifetime.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let handle = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (handle !== null) {
          clearTimeout(handle);
          timers.delete(handle);
        }
        lifetime.signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => finish();
      handle = setTimeout(() => {
        if (handle !== null) timers.delete(handle);
        handle = null;
        finish();
      }, ms);
      timers.add(handle);
      lifetime.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function safeGet(name) {
    if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') return undefined;
    try {
      return ctx.get(name);
    } catch {
      return undefined;
    }
  }

  // ── 状态与配置 ────────────────────────────────────────────────────────────

  function status() {
    const configured = config.webhookUrl !== '';
    return {
      ok: true,
      configured,
      enabled: config.enabled,
      webhookMasked: configured ? WEBHOOK_MASK : null,
      linkAvailable: loginUrl !== null,
      dshVersion: currentVersion(),
      lastPush: readStateFile(homeDir),
    };
  }

  /**
   * 保存配置。
   * webhookUrl：非空字符串→校验保存；`""`→清除；缺省→保持。
   * enabled：boolean→更新；其他/缺省→保持。
   */
  function updateConfig(body) {
    const input = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const next = { webhookUrl: config.webhookUrl, enabled: config.enabled };

    if (Object.prototype.hasOwnProperty.call(input, 'webhookUrl')) {
      const raw = input.webhookUrl;
      if (typeof raw !== 'string') {
        return { ok: false, httpStatus: 400, error: 'Webhook 地址必须是字符串' };
      }
      if (raw === '') {
        next.webhookUrl = '';
      } else {
        const checked = validateWebhookUrl(raw);
        if (!checked.ok) return { ok: false, httpStatus: 400, error: checked.error };
        next.webhookUrl = checked.value;
      }
    }
    if (typeof input.enabled === 'boolean') next.enabled = input.enabled;

    try {
      writeConfigFile(homeDir, next);
    } catch {
      return { ok: false, httpStatus: 500, error: '保存企业微信配置失败' };
    }
    config = next;
    return { ok: true, status: status() };
  }

  // ── 登录链接收集 ──────────────────────────────────────────────────────────

  /** 主动 emit 收集一次入口链接（对 ctx.get / 服务缺失容错）。 */
  function collectActive(allowSchedule = true) {
    if (disposed) return loginUrl;
    const previousSuppress = suppressAutoSchedule;
    if (!allowSchedule) suppressAutoSchedule = true;
    try {
      const webServer = safeGet('webServer') ?? ctx?.webServer;
      if (!webServer || typeof ctx?.emit !== 'function') return loginUrl;
      const webApp = safeGet('webApp') ?? ctx?.webApp;
      let baseUrl = '';
      if (webApp && typeof webApp.getAdvertisedUrl === 'function') {
        try {
          baseUrl = webApp.getAdvertisedUrl();
        } catch {
          baseUrl = '';
        }
      }
      if ((typeof baseUrl !== 'string' || baseUrl === '') && typeof webServer.getOrigin === 'function') {
        try {
          baseUrl = webServer.getOrigin();
        } catch {
          baseUrl = '';
        }
      }
      if (typeof baseUrl !== 'string' || baseUrl === '') return loginUrl;
      const entries = [];
      ctx.emit(webServer, 'webserver/entry-url', baseUrl, entries);
      const found = extractTokenEntry(entries);
      if (found !== null) {
        loginUrl = found;
        if (allowSchedule) scheduleAutoPush();
      }
    } catch {
      // 服务缺失或 emit 失败时保持静默，不影响插件加载。
    } finally {
      suppressAutoSchedule = previousSuppress;
    }
    return loginUrl;
  }

  function adoptEntryUrl(entries, allowSchedule) {
    const found = extractTokenEntry(entries);
    if (found === null) return false;
    loginUrl = found;
    if (allowSchedule) scheduleAutoPush();
    return true;
  }

  /** 监听 `webserver/entry-url`：所有监听器同步填完 entries 后延迟一小会儿再发。 */
  function handleEntryUrl(_baseUrl, entries) {
    if (disposed) return;
    const allowSchedule = !suppressAutoSchedule;
    if (adoptEntryUrl(entries, allowSchedule)) return;
    if (!Array.isArray(entries)) return;
    // 本监听器可能排在其他监听器之前，此刻 entries 还没被填完；
    // 同步 emit 结束后用微任务重扫同一个数组（监听器契约保证同步追加）。
    Promise.resolve().then(() => {
      if (disposed) return;
      adoptEntryUrl(entries, allowSchedule);
    }).catch(() => {});
  }

  /**
   * 启动后自动推送一次。
   * 未配置/未启用/无链接时不算已尝试，后续事件或兜底定时器仍可重试。
   */
  function scheduleAutoPush() {
    if (disposed || autoAttempted || autoCheckActive || suppressAutoSchedule || pushTimer !== null) return;
    pushTimer = scheduleTimer(() => {
      pushTimer = null;
      autoCheckActive = true;
      try {
        if (disposed || autoAttempted) return;
        if (config.webhookUrl === '' || config.enabled !== true) return;
        if (loginUrl === null) collectActive();
        if (loginUrl === null) return;
        autoAttempted = true;
        const link = loginUrl;
        void sendAndRecord('startup', link).catch(() => {});
      } finally {
        autoCheckActive = false;
      }
    }, startupDelayMs);
  }

  /** loader await 后若一直没收到事件/链接，主动收集一次；仍失败则有限重试。 */
  function armFallbackTimer() {
    if (disposed || autoAttempted || fallbackTimer !== null) return;
    const delay = fallbackAttempts === 0 ? startupDelayMs : fallbackRetryMs;
    fallbackTimer = scheduleTimer(() => {
      fallbackTimer = null;
      if (disposed || autoAttempted) return;
      if (loginUrl === null) collectActive();
      fallbackAttempts += 1;
      if (loginUrl !== null) {
        scheduleAutoPush();
        return;
      }
      if (fallbackAttempts < maxFallbackAttempts) armFallbackTimer();
    }, delay);
  }

  function startFallbackAfterLoader() {
    let settled;
    try {
      const loader = safeGet('loader') ?? ctx?.loader;
      if (loader && typeof loader.await === 'function') settled = loader.await();
    } catch {
      settled = undefined;
    }
    if (settled && typeof settled.then === 'function') {
      settled.then(
        () => { if (!disposed) armFallbackTimer(); },
        () => { if (!disposed) armFallbackTimer(); },
      );
    } else {
      armFallbackTimer();
    }
  }

  // ── 发送与重试 ────────────────────────────────────────────────────────────

  function secretsFor(webhookUrl, link) {
    const secrets = [];
    const key = keyOfWebhook(webhookUrl);
    if (key !== '') secrets.push(key);
    const token = tokenOfLink(link);
    if (token !== '') secrets.push(token);
    return secrets;
  }

  async function readResponsePayload(response) {
    if (response && typeof response.text === 'function') {
      const text = await response.text();
      let data = null;
      if (typeof text === 'string' && text.trim() !== '') {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return { text: typeof text === 'string' ? text : '', data };
    }
    if (response && typeof response.json === 'function') {
      try {
        const data = await response.json();
        return { text: JSON.stringify(data), data };
      } catch {
        return { text: '', data: null };
      }
    }
    return { text: '', data: null };
  }

  /** 单次请求；只有网络错误/超时/读响应中断标记为 retryable。 */
  async function requestOnce(webhookUrl, payload, secrets) {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // 忽略。
      }
    }, timeoutMs);
    const onLifetimeAbort = () => {
      try {
        controller.abort();
      } catch {
        // 忽略。
      }
    };
    if (lifetime.signal.aborted) {
      onLifetimeAbort();
    } else {
      lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    }

    try {
      let response;
      try {
        response = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (disposed && !timedOut) {
          return { ok: false, retryable: false, error: redactSensitive('网络错误：请求已取消', secrets) };
        }
        const name = error && error.name ? `${error.name}: ` : '';
        const message = error && error.message ? error.message : String(error ?? '');
        const reason = timedOut ? `请求超时（${timeoutMs}ms）` : `${name}${message}`.trim();
        return {
          ok: false,
          retryable: true,
          error: redactSensitive(`网络错误：${reason}`, secrets),
        };
      }

      const httpStatus = typeof response?.status === 'number' ? response.status : 0;
      // 企业微信成功判定严格要求 HTTP 200 且 JSON errcode 严格等于数字 0。
      const httpOk = httpStatus === 200 && (typeof response?.ok === 'boolean' ? response.ok : true);

      let payloadResult;
      try {
        payloadResult = await readResponsePayload(response);
      } catch (error) {
        const name = error && error.name ? `${error.name}: ` : '';
        const message = error && error.message ? error.message : String(error ?? '');
        return {
          ok: false,
          retryable: true,
          error: redactSensitive(`网络错误：读取响应失败 ${name}${message}`.trim(), secrets),
        };
      }
      const data = payloadResult.data;

      if (!httpOk) {
        const parts = [`HTTP ${httpStatus}`];
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          if (data.errcode !== undefined) parts.push(`errcode=${data.errcode}`);
          if (data.errmsg !== undefined) parts.push(`errmsg=${data.errmsg}`);
        } else if (payloadResult.text.trim() !== '') {
          parts.push(payloadResult.text.trim());
        }
        return { ok: false, retryable: false, error: redactSensitive(parts.join(' '), secrets) };
      }

      // 企业微信成功判定：HTTP 200 且 JSON 的 errcode 严格等于数字 0。
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.errcode !== 0) {
        const errcode = data && typeof data === 'object' && !Array.isArray(data) && data.errcode !== undefined
          ? data.errcode
          : '缺失';
        const errmsg = data && typeof data === 'object' && !Array.isArray(data) && data.errmsg !== undefined
          ? String(data.errmsg)
          : '';
        const parts = [`HTTP ${httpStatus}`, `errcode=${errcode}`];
        if (errmsg !== '') parts.push(`errmsg=${errmsg}`);
        else if (payloadResult.text.trim() !== '') parts.push(`响应：${payloadResult.text.trim()}`);
        return { ok: false, retryable: false, error: redactSensitive(parts.join(' '), secrets) };
      }

      return { ok: true, retryable: false, error: null };
    } finally {
      clearTimeout(timeoutHandle);
      lifetime.signal.removeEventListener('abort', onLifetimeAbort);
    }
  }

  async function sendWithRetries(webhookUrl, payload, trigger, link) {
    const secrets = secretsFor(webhookUrl, link);
    const delays = trigger === 'test' ? testRetryDelaysMs : retryDelaysMs;
    const maxAttempts = 1 + Math.max(0, delays.length);
    let lastError = '未知错误';
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0 && (disposed || lifetime.signal.aborted)) break;
      const result = await requestOnce(webhookUrl, payload, secrets);
      if (result.ok) return { ok: true, error: null };
      lastError = result.error;
      if (!result.retryable) return { ok: false, error: lastError };
      if (attempt < maxAttempts - 1) {
        await sleep(delays[attempt] ?? 0);
        if (disposed || lifetime.signal.aborted) break;
      }
    }
    return { ok: false, error: redactSensitive(lastError, secrets) };
  }

  async function sendAndRecord(trigger, link) {
    const webhookUrl = config.webhookUrl;
    const payload = {
      msgtype: 'text',
      text: { content: buildMessageContent(link, trigger, currentVersion(), currentDate()) },
    };
    const result = await sendWithRetries(webhookUrl, payload, trigger, link);
    if (!disposed) {
      const record = {
        ok: result.ok,
        at: currentDate().toISOString(),
        trigger,
        error: result.ok ? null : result.error,
      };
      try {
        writeStateFile(homeDir, record);
      } catch {
        // 状态写不进去不影响推送结果。
      }
    }
    const label = trigger === 'test' ? '测试' : '启动';
    if (result.ok) logInfo(`[dsh-restart-autostart] 企业微信推送成功（${label}）`);
    else {
      // 日志比状态文件更严格：原因里的 URL 整段替换，避免打印登录链接或 webhook 的任何片段。
      const reasonForLog = String(result.error ?? '').replace(/https?:\/\/[^\s"'<>]+/g, '[URL已脱敏]');
      logWarn(`[dsh-restart-autostart] 企业微信推送失败（${label}）：${reasonForLog}`);
    }
    return result;
  }

  /** 测试接口：用当前配置立即发一条测试消息；成功/失败都写状态文件。 */
  async function sendTest() {
    if (config.webhookUrl === '') {
      return { ok: false, httpStatus: 400, error: '请先保存企业微信群机器人 Webhook 地址' };
    }
    if (loginUrl === null) collectActive(false);
    if (loginUrl === null) {
      return { ok: false, httpStatus: 400, error: '当前拿不到带 token 的登录链接，请确认 DSH 已正常启动' };
    }
    const result = await sendAndRecord('test', loginUrl);
    return {
      ok: result.ok,
      error: result.ok ? null : result.error,
      status: status(),
      httpStatus: 200,
    };
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const handle of timers) clearTimeout(handle);
    timers.clear();
    pushTimer = null;
    fallbackTimer = null;
    try {
      lifetime.abort();
    } catch {
      // 忽略。
    }
    if (typeof offEntryUrl === 'function') {
      try {
        offEntryUrl();
      } catch {
        // 忽略。
      }
      offEntryUrl = null;
    }
  }

  function attach() {
    const canListen = ctx !== null && typeof ctx === 'object' && typeof ctx.on === 'function';
    const canEmit = ctx !== null && typeof ctx === 'object' && typeof ctx.emit === 'function';

    if (canListen) {
      try {
        const off = ctx.on('webserver/entry-url', handleEntryUrl);
        if (typeof off === 'function') offEntryUrl = off;
      } catch {
        // 监听失败不影响路由与测试能力。
      }
    }

    // 监听器本身由 cordis 卸载时自动移除；这里统一清理定时器与在途重试。
    if (ctx !== null && typeof ctx === 'object' && typeof ctx.effect === 'function') {
      try {
        ctx.effect(() => () => dispose(), 'dsh-restart-autostart: wechat push');
      } catch {
        // 极简测试桩没有 effect 时忽略。
      }
    }

    // 极简桩（既不能监听也不能 emit）不启动兜底定时器，避免无意义的计时器残留。
    if (canListen || canEmit) startFallbackAfterLoader();
  }

  attach();

  return { status, updateConfig, sendTest, dispose };
}

// ── 模块级默认实例（供 lib/index.js 路由与外部调用） ───────────────────────────

let activeService = null;

/**
 * 初始化模块级服务并挂载监听/启动推送。
 * @param ctx - cordis 宿主上下文。
 * @param options - 透传给 createWechatService 的测试注入项。
 */
export function setup(ctx, options = {}) {
  if (activeService !== null) {
    try {
      activeService.dispose();
    } catch {
      // 忽略旧实例清理失败。
    }
  }
  activeService = createWechatService(ctx, options);
  return activeService;
}

function requireActive() {
  if (activeService === null) throw new Error('企业微信推送服务尚未初始化');
  return activeService;
}

/** 模块级 status（需先 setup）。 */
export function status() {
  if (activeService === null) {
    const homeDir = resolveHomeDir();
    const config = readConfigFile(homeDir);
    const configured = config.webhookUrl !== '';
    let version = null;
    try {
      version = localVersion();
    } catch {
      version = null;
    }
    return {
      ok: true,
      configured,
      enabled: config.enabled,
      webhookMasked: configured ? WEBHOOK_MASK : null,
      linkAvailable: false,
      dshVersion: typeof version === 'string' && version !== '' ? version : null,
      lastPush: readStateFile(homeDir),
    };
  }
  return activeService.status();
}

/** 模块级 updateConfig；服务未初始化时抛错（需先 setup）。 */
export function updateConfig(body) {
  return requireActive().updateConfig(body);
}

/** 模块级 sendTest；服务未初始化时抛错（需先 setup）。 */
export function sendTest() {
  return requireActive().sendTest();
}
