/**
 * 企业微信推送宿主侧回归测试。
 *
 * 隔离原则：不碰真实 HOME、不碰真实 ~/.dsh-restart-autostart、不联网。
 *   - 顶层先 mkdtemp，把 HOME / DSH_RESTART_AUTOSTART_HOME / DSH_RESTART_PREFIX_DIR
 *     全部指向临时目录，再动态 import 插件模块（guard/version 的 HOME_DIR 在 import 时求值）；
 *   - webhook 请求全部走注入的假 fetch；路由测试临时替换 globalThis.fetch 并在 finally 还原；
 *   - 每个用例独立临时 home，服务用完 dispose 清理定时器。
 *
 * 跑法：node test/wechat-host.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-host-test-'));
const TEST_HOME = path.join(ROOT, 'home');
const TEST_PREFIX = path.join(ROOT, 'prefix');
const TEST_PKG_DIR = path.join(TEST_PREFIX, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
fs.mkdirSync(TEST_HOME, { recursive: true });
fs.mkdirSync(TEST_PKG_DIR, { recursive: true });
fs.writeFileSync(
  path.join(TEST_PKG_DIR, 'package.json'),
  `${JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9-test' }, null, 2)}\n`,
  'utf8',
);

const ORIGINAL_ENV = {
  HOME: process.env.HOME,
  DSH_RESTART_AUTOSTART_HOME: process.env.DSH_RESTART_AUTOSTART_HOME,
  DSH_RESTART_PREFIX_DIR: process.env.DSH_RESTART_PREFIX_DIR,
};
process.env.HOME = TEST_HOME;
process.env.DSH_RESTART_AUTOSTART_HOME = path.join(ROOT, 'dsh-home');
process.env.DSH_RESTART_PREFIX_DIR = TEST_PREFIX;

function moduleUrl(relative) {
  return pathToFileURL(path.join(REPO, relative)).href;
}

const wechat = await import(moduleUrl('lib/wechat/index.js'));
const indexMod = await import(moduleUrl('lib/index.js'));

after(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let caseSeq = 0;
function makeCaseRoot() {
  caseSeq += 1;
  return fs.mkdtempSync(path.join(ROOT, `case-${caseSeq}-`));
}

function makeHome() {
  return path.join(makeCaseRoot(), 'dsh-home');
}

function prepareConfig(homeDir, config) {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const file = path.join(homeDir, 'wechat.json');
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function presetHome(webhookUrl, enabled = true) {
  const homeDir = makeHome();
  prepareConfig(homeDir, { webhookUrl, enabled });
  return homeDir;
}

const VALID_WEBHOOK = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=TEST_KEY_SECRET';

function silentLogger() {
  return {
    lines: [],
    log(message) { this.lines.push(String(message)); },
    warn(message) { this.lines.push(String(message)); },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 10, label = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(body); },
  };
}

function makeFakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const record = {
      url,
      init,
      body: init && typeof init.body === 'string' ? JSON.parse(init.body) : null,
      at: Date.now(),
    };
    calls.push(record);
    return handler(record, calls.length, calls);
  };
  fn.calls = calls;
  return fn;
}

/** 模拟 token 插件：在 entry-url 事件里 push 带 token 的入口。 */
function installTokenListener(ctx) {
  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    if (!ctx.tokenAvailable) return;
    entries.push({ label: 'dsh web', url: `${baseUrl}/?token=${ctx.token}`, open: true });
  });
}

/** 构造模拟 DSH 的极简 ctx（含 token 插件的 entry-url 监听器）。 */
function createFakeCtx({
  token = 'TEST_TOKEN_SECRET',
  advertised = 'https://dsh.example.test',
  addTokenListener = true,
} = {}) {
  const listeners = new Map();
  const effects = [];
  const ctx = {
    tokenAvailable: true,
    token,
    advertised,
    routes: new Map(),
    emitCalls: 0,
    webServer: {
      getOrigin: () => advertised,
      register(route) {
        ctx.routes.set(route.path, route);
        return () => {};
      },
    },
    webApp: { getAdvertisedUrl: () => advertised },
    loader: { await: () => Promise.resolve() },
    effect(fn, _label) {
      const disposer = fn();
      if (typeof disposer === 'function') effects.push(disposer);
      return disposer;
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    emit(_target, event, ...args) {
      ctx.emitCalls += 1;
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args);
    },
    get(name) {
      if (name === 'webApp') return ctx.webApp;
      if (name === 'loader') return ctx.loader;
      if (name === 'webServer') return ctx.webServer;
      return undefined;
    },
    dispose() {
      for (const disposer of effects.splice(0).reverse()) {
        try {
          disposer();
        } catch {
          // 忽略清理异常。
        }
      }
    },
  };
  if (addTokenListener) installTokenListener(ctx);
  return ctx;
}

function makeService(ctx, homeDir, extra = {}) {
  const options = {
    homeDir,
    logger: silentLogger(),
    startupDelayMs: 5,
    fallbackRetryMs: 5,
    maxFallbackAttempts: 2,
    retryDelaysMs: [5, 5],
    testRetryDelaysMs: [5, 5],
    timeoutMs: 200,
    ...extra,
  };
  return wechat.createWechatService(ctx, options);
}

async function applyWithHome(homeDir, ctx) {
  const previous = process.env.DSH_RESTART_AUTOSTART_HOME;
  process.env.DSH_RESTART_AUTOSTART_HOME = homeDir;
  try {
    indexMod.apply(ctx);
  } finally {
    if (previous === undefined) delete process.env.DSH_RESTART_AUTOSTART_HOME;
    else process.env.DSH_RESTART_AUTOSTART_HOME = previous;
  }
}

function makeFakeRequest({ method = 'POST', body = '' } = {}) {
  const stream = new Readable({ read() { /* 由下方 push 提供数据 */ } });
  stream.method = method;
  stream.headers = { host: '127.0.0.1:39999' };
  if (body !== '') stream.push(body);
  stream.push(null);
  return stream;
}

function createFakeResponse() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 0,
    responseHeaders: {},
    body: '',
    done,
    writeHead(status, headers) {
      this.statusCode = status;
      this.responseHeaders = headers || {};
      return this;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        this.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      }
      resolveDone();
    },
  };
}

async function callRoute(routes, routePath, options = {}) {
  const route = routes.get(routePath);
  assert.ok(route, `路由未注册：${routePath}`);
  const response = createFakeResponse();
  await route.handler(makeFakeRequest(options), response);
  let json = null;
  try {
    json = JSON.parse(response.body);
  } catch {
    json = null;
  }
  return { status: response.statusCode, body: response.body, json };
}

// ── 用例 ──────────────────────────────────────────────────────────────────────

test('webhook URL 校验：合法通过，非法拒绝且不回显 key', () => {
  const valid = wechat.validateWebhookUrl(VALID_WEBHOOK);
  assert.equal(valid.ok, true);
  assert.equal(valid.value, VALID_WEBHOOK);

  const cases = [
    ['http 拒绝', 'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET123'],
    ['非企业微信 host 拒绝', 'https://evil.example.com/cgi-bin/webhook/send?key=SECRET123'],
    ['无 key 拒绝', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send'],
    ['空 key 拒绝', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key='],
    ['重复 key 拒绝', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET123&key=OTHER'],
    ['额外参数拒绝', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET123&debug=1'],
    ['错误路径拒绝', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/other?key=SECRET123'],
    ['指定端口拒绝', 'https://qyapi.weixin.qq.com:444/cgi-bin/webhook/send?key=SECRET123'],
    ['key 含非法字符拒绝', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET%20BAD'],
  ];
  for (const [label, bad] of cases) {
    const result = wechat.validateWebhookUrl(bad);
    assert.equal(result.ok, false, label);
    assert.match(result.error, /[\u4e00-\u9fa5]/, `${label}：错误信息应为中文`);
    assert.equal(result.error.includes('SECRET123'), false, `${label}：错误信息不得回显 key`);
    assert.equal(result.error.includes('SECRET'), false, `${label}：错误信息不得回显 key 片段`);
  }
});

test('配置保存/读取/掩码/enabled 开关/清除/损坏降级/文件权限 0600 与目录 0700', () => {
  const root = makeCaseRoot();
  const home = path.join(root, 'dsh-home'); // 不存在，由服务首次写入时创建

  const svc = wechat.createWechatService({}, {
    homeDir: home,
    logger: silentLogger(),
    fetch: async () => { throw new Error('配置操作不应触发发送'); },
  });

  assert.deepEqual(svc.status(), {
    ok: true,
    configured: false,
    enabled: true,
    webhookMasked: null,
    linkAvailable: false,
    dshVersion: '9.9.9-test',
    lastPush: null,
  });

  // 状态文件损坏时安全降级为无状态
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, 'wechat-state.json'), '{broken', { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(path.join(home, 'wechat-state.json'), 0o600);
  assert.equal(svc.status().lastPush, null);

  // 保存合法 webhook
  let result = svc.updateConfig({ webhookUrl: VALID_WEBHOOK, enabled: true });
  assert.equal(result.ok, true);
  assert.equal(result.status.configured, true);
  assert.equal(result.status.enabled, true);
  assert.equal(result.status.webhookMasked, wechat.WEBHOOK_MASK);
  assert.equal(JSON.stringify(result).includes('TEST_KEY_SECRET'), false);
  assert.equal(JSON.stringify(result.status).includes(VALID_WEBHOOK), false);

  const configFile = path.join(home, 'wechat.json');
  const stateFile = path.join(home, 'wechat-state.json');
  assert.equal(fs.statSync(home).mode & 0o777, 0o700, '配置目录应为 0700');
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600, 'wechat.json 应为 0600');
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600, 'wechat-state.json 应为 0600');
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), {
    webhookUrl: VALID_WEBHOOK,
    enabled: true,
  });

  // 新服务从磁盘读取
  const svc2 = wechat.createWechatService({}, {
    homeDir: home,
    logger: silentLogger(),
    fetch: async () => { throw new Error('不应发送'); },
  });
  assert.equal(svc2.status().configured, true);
  assert.equal(svc2.status().enabled, true);
  assert.equal(svc2.status().webhookMasked, wechat.WEBHOOK_MASK);

  // enabled 开关，缺省字段保持不变
  result = svc2.updateConfig({ enabled: false });
  assert.equal(result.ok, true);
  assert.equal(result.status.enabled, false);
  assert.equal(result.status.configured, true);
  result = svc2.updateConfig({});
  assert.equal(result.ok, true);
  assert.equal(result.status.enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).webhookUrl, VALID_WEBHOOK);

  // 非法 URL 不修改既有配置
  result = svc2.updateConfig({ webhookUrl: 'http://evil.example.com/?key=BADKEY_SECRET' });
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 400);
  assert.match(result.error, /[\u4e00-\u9fa5]/);
  assert.equal(result.error.includes('BADKEY_SECRET'), false);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).webhookUrl, VALID_WEBHOOK);

  // 空字符串清除 webhook，enabled 保留
  result = svc2.updateConfig({ webhookUrl: '' });
  assert.equal(result.ok, true);
  assert.equal(result.status.configured, false);
  assert.equal(result.status.webhookMasked, null);
  assert.equal(result.status.enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), { webhookUrl: '', enabled: false });
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);

  // 配置文件损坏时安全降级为未配置
  fs.writeFileSync(configFile, '{broken', { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(configFile, 0o600);
  const svc3 = wechat.createWechatService({}, { homeDir: home, logger: silentLogger() });
  assert.equal(svc3.status().configured, false);
  assert.equal(svc3.status().webhookMasked, null);
  assert.equal(svc3.status().lastPush, null);

  svc.dispose();
  svc2.dispose();
  svc3.dispose();
});

test('HOME_DIR 解析遵循 DSH_RESTART_AUTOSTART_HOME，默认落临时 HOME', () => {
  const previous = process.env.DSH_RESTART_AUTOSTART_HOME;
  try {
    const target = path.join(ROOT, 'env-isolated-home');
    process.env.DSH_RESTART_AUTOSTART_HOME = target;
    assert.equal(wechat.resolveHomeDir(), path.resolve(target));

    delete process.env.DSH_RESTART_AUTOSTART_HOME;
    assert.equal(wechat.resolveHomeDir(), path.join(TEST_HOME, '.dsh-restart-autostart'));
  } finally {
    if (previous === undefined) delete process.env.DSH_RESTART_AUTOSTART_HOME;
    else process.env.DSH_RESTART_AUTOSTART_HOME = previous;
  }
});

test('事件触发启动自动推送一次：请求 URL/JSON/内容/状态/掩码/不重复', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const token = 'AUTO_TOKEN_SECRET';
  const ctx = createFakeCtx({ token });
  const fetch = makeFakeFetch(() => jsonResponse(200, { errcode: 0, errmsg: 'ok' }));
  const logger = silentLogger();
  const svc = makeService(ctx, home, { fetch, logger });

  const entries = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), entries);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].url.includes(`token=${token}`));

  await waitFor(() => fetch.calls.length >= 1, { label: '自动推送请求发出' });
  const stateFile = path.join(home, 'wechat-state.json');
  await waitFor(() => fs.existsSync(stateFile), { label: '推送状态落盘' });

  assert.equal(fetch.calls.length, 1);
  const call = fetch.calls[0];
  assert.equal(call.url, VALID_WEBHOOK);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['content-type'], 'application/json');
  assert.deepEqual(call.body.msgtype, 'text');
  const content = call.body.text.content;
  assert.match(content, /【DSH 远程连接通知】/);
  assert.ok(content.includes('DSH 已启动，以下为当前远程连接登录链接（重启后有效）：'));
  assert.ok(content.includes(`https://dsh.example.test/?token=${token}`));
  assert.ok(content.includes('DSH 版本：9.9.9-test'));
  assert.match(content, /发送时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（北京时间）/);
  assert.equal(content.includes('TEST_KEY_SECRET'), false, '消息不得泄露 webhook');

  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.ok, true);
  assert.equal(state.trigger, 'startup');
  assert.equal(state.error, null);
  assert.ok(!Number.isNaN(Date.parse(state.at)), 'at 应为 ISO 时间');

  const status = svc.status();
  assert.equal(status.ok, true);
  assert.equal(status.linkAvailable, true);
  assert.equal(status.lastPush.ok, true);
  assert.equal(status.lastPush.trigger, 'startup');
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes('TEST_KEY_SECRET'), false, 'status 不得泄露完整 webhook');
  assert.equal(serialized.includes(VALID_WEBHOOK), false, 'status 不得泄露完整 webhook');
  assert.equal(serialized.includes(token), false, 'status 不得泄露 token');
  assert.equal(serialized.includes('dsh.example.test/?token'), false, 'status 不得泄露登录链接');

  // 二次事件不重复推
  const secondEntries = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), secondEntries);
  await sleep(80);
  assert.equal(fetch.calls.length, 1, '每次宿主进程只应自动推送一次');

  for (const line of logger.lines) {
    assert.equal(line.includes('TEST_KEY_SECRET'), false);
    assert.equal(line.includes(token), false);
  }
  assert.ok(logger.lines.some((line) => line.includes('成功')), '应记录成功日志');

  svc.dispose();
  ctx.dispose();
});

test('未配置或 enabled=false 不发送、不写状态', async () => {
  // 未配置
  const home1 = makeHome();
  const ctx1 = createFakeCtx({ token: 'TOKEN_NOT_CONFIGURED' });
  const fetch1 = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  const svc1 = makeService(ctx1, home1, { fetch: fetch1 });
  ctx1.emit(ctx1.webServer, 'webserver/entry-url', ctx1.webApp.getAdvertisedUrl(), []);
  await sleep(80);
  assert.equal(fetch1.calls.length, 0);
  assert.equal(fs.existsSync(path.join(home1, 'wechat-state.json')), false);
  assert.equal(svc1.status().linkAvailable, true);
  assert.equal(svc1.status().lastPush, null);
  svc1.dispose();
  ctx1.dispose();

  // enabled=false
  const home2 = presetHome(VALID_WEBHOOK, false);
  const ctx2 = createFakeCtx({ token: 'TOKEN_DISABLED' });
  const fetch2 = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  const svc2 = makeService(ctx2, home2, { fetch: fetch2 });
  ctx2.emit(ctx2.webServer, 'webserver/entry-url', ctx2.webApp.getAdvertisedUrl(), []);
  await sleep(80);
  assert.equal(fetch2.calls.length, 0);
  assert.equal(fs.existsSync(path.join(home2, 'wechat-state.json')), false);
  assert.equal(svc2.status().configured, true);
  assert.equal(svc2.status().enabled, false);
  svc2.dispose();
  ctx2.dispose();
});

test('未收到 entry-url 事件时：loader await 后主动兜底收集并推送', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const ctx = createFakeCtx({ token: 'FALLBACK_TOKEN_SECRET' });
  const fetch = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  const svc = makeService(ctx, home, { fetch, startupDelayMs: 5, fallbackRetryMs: 5 });

  // 不 emit 事件，由服务自己 loader.await 后 collectActive
  await waitFor(() => fetch.calls.length === 1, { label: '兜底收集后推送' });
  assert.ok(ctx.emitCalls >= 1, '应主动 emit 收集入口');
  assert.ok(fetch.calls[0].body.text.content.includes('FALLBACK_TOKEN_SECRET'));
  await waitFor(() => fs.existsSync(path.join(home, 'wechat-state.json')), { label: '状态落盘' });

  svc.dispose();
  ctx.dispose();
});

test('监听器顺序无关：本插件监听器排在 token 插件之前也能抓到链接', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const token = 'ORDER_TOKEN_SECRET';
  const ctx = createFakeCtx({ token, addTokenListener: false });
  const fetch = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  // 先创建服务（本插件监听器先注册），再挂 token 插件监听器。
  const svc = makeService(ctx, home, { fetch });
  installTokenListener(ctx);

  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), []);
  await waitFor(() => fetch.calls.length === 1, { label: '反序监听器下仍能推送' });
  assert.ok(fetch.calls[0].body.text.content.includes(`token=${token}`));

  svc.dispose();
  ctx.dispose();
});

test('卸载 dispose 清理兜底定时器，不再主动收集', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const ctx = createFakeCtx({ token: 'TOKEN_DISPOSED' });
  const fetch = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  const svc = makeService(ctx, home, { fetch, startupDelayMs: 30, fallbackRetryMs: 30 });
  svc.dispose();
  ctx.dispose();
  await sleep(120);
  assert.equal(ctx.emitCalls, 0);
  assert.equal(fetch.calls.length, 0);
});

test('网络错误失败：最多 3 次尝试、状态落盘、脱敏且 ≤200 字符', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const token = 'RETRY_TOKEN_SECRET';
  const ctx = createFakeCtx({ token });
  const logger = silentLogger();
  const fetch = makeFakeFetch(() => {
    throw new Error(`connect failed ${VALID_WEBHOOK}&extra=1 and https://dsh.example.test/?token=${token}&x=1`);
  });
  const svc = makeService(ctx, home, {
    fetch,
    logger,
    startupDelayMs: 5,
    retryDelaysMs: [10, 20],
  });

  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), []);
  const stateFile = path.join(home, 'wechat-state.json');
  await waitFor(() => fs.existsSync(stateFile), { label: '失败状态落盘' });

  assert.equal(fetch.calls.length, 3, '网络错误应总共尝试 3 次（重试 2 次）');
  assert.ok(fetch.calls[1].at - fetch.calls[0].at >= 8, '第一次退避应生效');
  assert.ok(fetch.calls[2].at - fetch.calls[1].at >= 16, '第二次退避应生效');

  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.ok, false);
  assert.equal(state.trigger, 'startup');
  assert.equal(state.error.length <= 200, true, '错误信息应截断到 200 字符以内');
  assert.ok(state.error.includes('key=***'), '错误信息应脱敏 key');
  assert.ok(state.error.includes('token=***'), '错误信息应脱敏 token');
  assert.equal(state.error.includes('TEST_KEY_SECRET'), false);
  assert.equal(state.error.includes(token), false);
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

  assert.equal(logger.lines.length, 1);
  assert.match(logger.lines[0], /失败/);
  assert.equal(logger.lines[0].includes('TEST_KEY_SECRET'), false);
  assert.equal(logger.lines[0].includes(token), false);
  assert.equal(logger.lines[0].includes('?token='), false);

  svc.dispose();
  ctx.dispose();
});

test('网络错误后重试成功：状态标 ok=true', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const ctx = createFakeCtx({ token: 'RETRY_OK_TOKEN' });
  const fetch = makeFakeFetch((_call, attempt) => {
    if (attempt === 1) throw new Error('ECONNRESET');
    return jsonResponse(200, { errcode: 0, errmsg: 'ok' });
  });
  const svc = makeService(ctx, home, { fetch, retryDelaysMs: [5, 5] });

  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), []);
  const stateFile = path.join(home, 'wechat-state.json');
  await waitFor(() => fs.existsSync(stateFile), { label: '重试成功状态落盘' });

  assert.equal(fetch.calls.length, 2);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.ok, true);
  assert.equal(state.error, null);
  assert.equal(state.trigger, 'startup');

  svc.dispose();
  ctx.dispose();
});

test('极简 ctx（仅有 webServer/effect）下 apply 可加载且启动不落盘', () => {
  const home = makeHome();
  const routes = new Map();
  const disposers = [];
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => {};
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
  };
  const previous = process.env.DSH_RESTART_AUTOSTART_HOME;
  process.env.DSH_RESTART_AUTOSTART_HOME = home;
  try {
    indexMod.apply(ctx);
  } finally {
    if (previous === undefined) delete process.env.DSH_RESTART_AUTOSTART_HOME;
    else process.env.DSH_RESTART_AUTOSTART_HOME = previous;
  }
  assert.ok(routes.has('/dsh-restart-autostart/wechat/status'));
  assert.ok(routes.has('/dsh-restart-autostart/wechat/config'));
  assert.ok(routes.has('/dsh-restart-autostart/wechat/test'));
  assert.equal(fs.existsSync(home), false, '读配置不应创建目录或文件');
  for (const disposer of disposers.reverse()) disposer();
});

test('路由：状态/配置/405/测试消息成功与失败/未配置与无链接', async () => {
  // ── 未配置场景 ──────────────────────────────────────────────────────────
  const home0 = makeHome();
  const ctx0 = createFakeCtx();
  const originalFetch0 = globalThis.fetch;
  globalThis.fetch = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  try {
    await applyWithHome(home0, ctx0);
    let response = await callRoute(ctx0.routes, '/dsh-restart-autostart/wechat/status');
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, {
      ok: true,
      configured: false,
      enabled: true,
      webhookMasked: null,
      linkAvailable: false,
      dshVersion: '9.9.9-test',
      lastPush: null,
    });

    response = await callRoute(ctx0.routes, '/dsh-restart-autostart/wechat/test', { method: 'POST' });
    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { ok: false, error: '请先保存企业微信群机器人 Webhook 地址' });

    response = await callRoute(ctx0.routes, '/dsh-restart-autostart/wechat/config', { method: 'GET' });
    assert.equal(response.status, 405);
    response = await callRoute(ctx0.routes, '/dsh-restart-autostart/wechat/test', { method: 'GET' });
    assert.equal(response.status, 405);
  } finally {
    globalThis.fetch = originalFetch0;
    ctx0.dispose();
  }

  // ── 已配置场景 ──────────────────────────────────────────────────────────
  const home = makeHome();
  const token = 'ROUTE_TOKEN_SECRET';
  const routeWebhook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=ROUTE_KEY_SECRET';
  const ctx = createFakeCtx({ token });
  ctx.tokenAvailable = false; // 先模拟拿不到登录链接
  const fetch = makeFakeFetch(() => {
    if (fetch.mode === 'fail') return jsonResponse(200, { errcode: 93000, errmsg: 'invalid webhook url' });
    return jsonResponse(200, { errcode: 0, errmsg: 'ok' });
  });
  fetch.mode = 'ok';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    await applyWithHome(home, ctx);

    // 非法配置：400 中文错误、不回显 key、不落盘
    let response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/config', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl: `http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=ROUTE_KEY_SECRET` }),
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);
    assert.match(response.json.error, /[\u4e00-\u9fa5]/);
    assert.equal(JSON.stringify(response.json).includes('ROUTE_KEY_SECRET'), false);
    assert.equal(fs.existsSync(path.join(home, 'wechat.json')), false);

    // 保存合法配置：掩码返回、不回显完整 webhook
    response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/config', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl: routeWebhook, enabled: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.status.configured, true);
    assert.equal(response.json.status.webhookMasked, wechat.WEBHOOK_MASK);
    assert.equal(JSON.stringify(response.json).includes('ROUTE_KEY_SECRET'), false);
    assert.equal(JSON.stringify(response.json).includes(routeWebhook), false);
    assert.equal(fs.statSync(path.join(home, 'wechat.json')).mode & 0o777, 0o600);

    // 状态路由
    response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/status');
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.configured, true);
    assert.equal(response.json.enabled, true);
    assert.equal(response.json.webhookMasked, wechat.WEBHOOK_MASK);
    assert.equal(response.json.linkAvailable, false);
    assert.equal(JSON.stringify(response.json).includes('ROUTE_KEY_SECRET'), false);

    // 无链接：400 固定中文错误，且不发送
    response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/test', { method: 'POST' });
    assert.equal(response.status, 400);
    assert.deepEqual(response.json, {
      ok: false,
      error: '当前拿不到带 token 的登录链接，请确认 DSH 已正常启动',
    });
    assert.equal(fetch.calls.length, 0);

    // 有链接后测试成功：200 同步结果 + 测试消息内容 + 状态更新为 trigger:'test'
    ctx.tokenAvailable = true;
    response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/test', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.error, null);
    assert.equal(response.json.status.linkAvailable, true);
    assert.equal(response.json.status.lastPush.ok, true);
    assert.equal(response.json.status.lastPush.trigger, 'test');
    assert.equal(fetch.calls.length, 1);
    const call = fetch.calls[0];
    assert.equal(call.url, routeWebhook);
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers['content-type'], 'application/json');
    assert.equal(call.body.msgtype, 'text');
    const content = call.body.text.content;
    assert.ok(content.includes('测试'), '测试消息标题应含「测试」');
    assert.match(content, /【DSH 远程连接通知/);
    assert.ok(content.includes(`https://dsh.example.test/?token=${token}`));
    assert.ok(content.includes('DSH 版本：9.9.9-test'));
    assert.equal(content.includes('ROUTE_KEY_SECRET'), false);
    assert.equal(JSON.stringify(response.json).includes('ROUTE_KEY_SECRET'), false);
    assert.equal(JSON.stringify(response.json).includes(token), false);
    assert.equal(JSON.stringify(response.json).includes('?token='), false);

    const diskState = JSON.parse(fs.readFileSync(path.join(home, 'wechat-state.json'), 'utf8'));
    assert.equal(diskState.ok, true);
    assert.equal(diskState.trigger, 'test');
    assert.equal(diskState.error, null);
    assert.equal(fs.statSync(path.join(home, 'wechat-state.json')).mode & 0o777, 0o600);

    // errcode != 0 视为失败：HTTP 200 也不算成功、不重试、写状态
    fetch.mode = 'fail';
    response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/test', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, false);
    assert.ok(typeof response.json.error === 'string');
    assert.ok(response.json.error.includes('errcode=93000'));
    assert.ok(response.json.error.includes('invalid webhook url'));
    assert.equal(response.json.status.lastPush.ok, false);
    assert.equal(response.json.status.lastPush.trigger, 'test');
    assert.equal(response.json.status.lastPush.error, response.json.error);
    assert.equal(fetch.calls.length, 2, 'errcode 业务失败不应重试');
    assert.equal(JSON.stringify(response.json).includes('ROUTE_KEY_SECRET'), false);
    assert.equal(JSON.stringify(response.json).includes(token), false);

    // 状态路由依旧不泄露任何敏感值
    response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/status');
    assert.equal(response.status, 200);
    assert.equal(JSON.stringify(response.json).includes('ROUTE_KEY_SECRET'), false);
    assert.equal(JSON.stringify(response.json).includes(token), false);
    assert.equal(JSON.stringify(response.json).includes('?token='), false);
  } finally {
    globalThis.fetch = originalFetch;
    ctx.dispose();
  }
});

test('HTTP 非 200 视为失败且不重试，状态记录 HTTP 状态', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const ctx = createFakeCtx({ token: 'HTTP500_TOKEN' });
  const fetch = makeFakeFetch(() => jsonResponse(500, { errcode: 500, errmsg: 'server busy' }));
  const svc = makeService(ctx, home, { fetch });

  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), []);
  const stateFile = path.join(home, 'wechat-state.json');
  await waitFor(() => fs.existsSync(stateFile), { label: 'HTTP 失败状态落盘' });

  assert.equal(fetch.calls.length, 1);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.ok, false);
  assert.equal(state.trigger, 'startup');
  assert.ok(state.error.includes('HTTP 500'));
  assert.ok(state.error.includes('errcode=500'));

  svc.dispose();
  ctx.dispose();
});

test('测试接口重试后仍失败返回 200 ok=false 且状态 trigger=test', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const ctx = createFakeCtx({ token: 'TEST_RETRY_TOKEN' });
  const fetch = makeFakeFetch(() => { throw new Error('socket hang up'); });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    await applyWithHome(home, ctx);
    const response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/test', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, false);
    assert.ok(response.json.error.includes('网络错误'));
    assert.equal(response.json.status.lastPush.ok, false);
    assert.equal(response.json.status.lastPush.trigger, 'test');
  } finally {
    globalThis.fetch = originalFetch;
    ctx.dispose();
  }
});

test('测试接口主动收集链接不会顺手触发启动自动推送', async () => {
  const home = presetHome(VALID_WEBHOOK, true);
  const ctx = createFakeCtx({ token: 'TEST_ONLY_TOKEN' });
  const fetch = makeFakeFetch(() => jsonResponse(200, { errcode: 0 }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    await applyWithHome(home, ctx);
    const response = await callRoute(ctx.routes, '/dsh-restart-autostart/wechat/test', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    await sleep(80);
    assert.equal(fetch.calls.length, 1, '测试消息只应发一次，不应同时触发启动推送');
  } finally {
    globalThis.fetch = originalFetch;
    ctx.dispose();
  }
});

test('同源校验：域名访问（trustedHosts 放行）与跨站拒绝', () => {
  const post = (headers) => indexMod.isTrustedPost({ method: 'POST', headers });
  // 远程域名：浏览器点击走同源解析，Host/Origin 一致应放行。
  assert.equal(post({ host: 'dsh.wchros.cn', origin: 'https://dsh.wchros.cn' }), true);
  // 换任何域名都只看同源性，不写死域名。
  assert.equal(post({ host: 'dsh.example.com', origin: 'https://dsh.example.com' }), true);
  // 跨站 Origin 拒绝。
  assert.equal(post({ host: 'dsh.wchros.cn', origin: 'https://evil.example.com' }), false);
  // 端口不同的 Origin 拒绝。
  assert.equal(post({ host: 'dsh.wchros.cn', origin: 'https://dsh.wchros.cn:444' }), false);
  // sec-fetch-site: cross-site 拒绝。
  assert.equal(post({ host: 'dsh.wchros.cn', origin: 'https://dsh.wchros.cn', 'sec-fetch-site': 'cross-site' }), false);
  // 本机回环、无 Origin（curl）仍放行。
  assert.equal(post({ origin: 'http://127.0.0.1:3080' }), true);
  assert.equal(post({ host: '127.0.0.1:3080' }), true);
  // 非 POST 拒绝。
  assert.equal(indexMod.isTrustedPost({ method: 'GET', headers: { host: 'dsh.wchros.cn', origin: 'https://dsh.wchros.cn' } }), false);
});
