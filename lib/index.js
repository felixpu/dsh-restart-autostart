/**
 * dsh-restart-autostart —— DSH 进程控制插件（node 半身）。
 *
 * 启动时先做自愈（确认上次升级结果、收敛自启条目），再注册 HTTP 路由并把动作委派给子模块：
 *   manual/   手动重启；guard/ 重启守护；upgrade/ 一键升级；wechat/ 企业微信推送。
 *
 * 路由（全部经 {@link isTrustedPost} 校验同源）：
 *   GET  /dsh-restart-autostart/health                  存活探针
 *   POST /dsh-restart-autostart/restart                 手动重启
 *   GET  /dsh-restart-autostart/autostart/status        读取自启状态
 *   POST /dsh-restart-autostart/autostart/enable        启用自启
 *   POST /dsh-restart-autostart/autostart/disable       停用自启
 *   GET  /dsh-restart-autostart/upgrade/status          读取升级状态
 *   POST /dsh-restart-autostart/upgrade/check           强制查一次 GitHub 最新版
 *   POST /dsh-restart-autostart/upgrade/start           发起升级（异步，立即 202）
 *   POST /dsh-restart-autostart/upgrade/rollback        回滚（可指定版本，见 body.version）
 *   GET  /dsh-restart-autostart/upgrade/versions        已发布版本列表（会联网）
 *   POST /dsh-restart-autostart/upgrade/safe-mode/clear 退出安全模式（装回被隔离的插件并重启）
 *   GET  /dsh-restart-autostart/wechat/status           读取企业微信推送状态（只返回掩码）
 *   POST /dsh-restart-autostart/wechat/config           保存/清除企业微信群机器人 Webhook 与开关
 *   POST /dsh-restart-autostart/wechat/test             立即发送一条测试消息并等待结果
 *
 * @module dsh-restart-autostart
 */
import * as guard from './guard/index.js';
import { triggerRestart } from './manual/restart.js';
import * as upgrade from './upgrade/index.js';
import * as wechat from './wechat/index.js';

/** cordis 服务注入：注册路由要用 ctx.webServer。 */
export const inject = ['webServer'];

/** 插件名（与 cordis 条目名、client bundle id 一致）。 */
export const name = 'dsh-restart-autostart';

/** 默认回退端口：请求 Host 头解析失败时使用。 */
const FALLBACK_PORT = 7923;

/**
 * 校验请求是否可信：仅接受同源 POST，拒绝跨站请求（CSRF）。
 *
 * 重启与改自启都是破坏性/敏感操作，必须挡住浏览器里的第三方页面。
 * 校验：请求方法为 POST；sec-fetch-site 非 cross-site；Origin（或 Referer 回退）
 * 与请求 Host 的 authority 相同；无 Host 时 Origin 主机须为回环地址。
 * 经 connection.trustedHosts 放行的域名（如 https://dsh.wchros.cn）只要 Host 一致即放行。
 * 无 Origin/Referer 的请求（如 curl）放行；非浏览器的 Host/Origin 栅栏由 DSH Connection 先行校验。
 * @param request - 传入的 HTTP 请求。
 * @returns 是否为可信请求。
 */
export function isTrustedPost(request) {
  if (request.method !== 'POST') return false;
  const headers = request.headers ?? {};
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  const raw = headers.origin ?? headers.referer ?? '';
  if (raw === '') return true; // 非浏览器客户端（curl 等）不发 Origin，放行。
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const scheme = url.protocol === 'https:' ? 'https:' : url.protocol === 'http:' ? 'http:' : null;
  if (scheme === null) return false;
  const host = headers.host;
  if (typeof host === 'string' && host !== '') {
    try {
      // 按 Origin 的 scheme 解析 Host，使默认端口（443/80）归一化。
      const hostUrl = new URL(`${scheme}//${host}`);
      // 有 Host 时必须严格同 authority；不允许远程 Host 配回环 Origin。
      return hostUrl.host === url.host;
    } catch {
      return false;
    }
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/**
 * 读取请求体（这些路由不需要内容，但需把流读完以正常结束连接）。
 * @param request - 传入的 HTTP 请求。
 * @returns 请求体文本。
 */
function readBody(request) {
  return new Promise((resolve) => {
    let data = '';
    request.on('data', (chunk) => {
      data += chunk;
      if (data.length > 64 * 1024) request.destroy();
    });
    request.on('end', () => resolve(data));
    request.on('error', () => resolve(''));
  });
}

/**
 * 读取并解析 JSON 请求体；解析失败返回空对象。
 *
 * 升级接口把目标版本放在 body 里（可选）。这里对错误一律宽容 —— 传了非法 JSON
 * 就当作「没指定版本」，回退到缓存里的最新版，而不是让整个请求失败。
 * @param request - 传入的 HTTP 请求。
 * @returns 解析出的对象。
 */
async function readJsonBody(request) {
  const raw = await readBody(request);
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 发送 JSON 响应。
 * @param response - 传出响应。
 * @param status - HTTP 状态码。
 * @param payload - 可序列化的响应体。
 */
function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(body);
}

/**
 * 从请求 Host 头解析端口（如 localhost:3080 → 3080）。
 * @param request - 传入的 HTTP 请求。
 * @returns 端口号。
 */
function portFromRequest(request) {
  const host = request.headers.host ?? '';
  const match = host.match(/:(\d+)$/);
  return match ? Number(match[1]) : FALLBACK_PORT;
}

/**
 * 插件入口：注册四组路由。
 * @param ctx - cordis 宿主上下文。
 */
export function apply(ctx) {
  // 第一件事：确认上一次升级结果。能执行到这一行说明新宿主已起来、插件树已加载到最后，
  // 因此这是升级闭环的判定点；内部永不抛异常。详见 upgrade.reconcileAfterBoot。
  upgrade.reconcileAfterBoot();

  // 自愈收敛：宿主必然跑在「当前 node」上，是唯一能把条目里因 nvm 升级而失效的 node 路径
  // 改回来的一方（守护做不到）。只在真的改动时才写日志，且内部兜住异常。详见 guard.reconcileAll。
  guard.reconcileAll();

  /** 企业微信推送服务实例：在 apply 末尾由 wechat.setup(ctx) 创建/挂载。 */
  let wechatService = null;

  // ── 手动重启 ────────────────────────────────────────────────────────
  // 存活探针：前端重启后轮询它判断服务是否已恢复。只读、无副作用。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/health',
    handler: (_request, response) => {
      sendJson(response, 200, { ok: true });
    },
  }), 'dsh-restart-autostart: health route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/restart',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'restart requires a same-origin POST' });
        return;
      }
      await readBody(request);
  // 升级/回滚进行中禁止重启：此时杀掉宿主会中断正在执行的交换/回滚。
      if (upgrade.isBusy()) {
        sendJson(response, 409, { ok: false, error: '升级或回滚进行中，请等待完成后再重启' });
        return;
      }
      const port = portFromRequest(request);
      // 先把响应发出去再孵化重启子进程：该子进程随即会 kill 掉本宿主，
      // 若先孵化，响应可能来不及 flush 就被中断，前端会看到一次无谓的失败。
      sendJson(response, 200, { ok: true, port });
      triggerRestart(port);
    },
  }), 'dsh-restart-autostart: restart route');

  // ── 重启守护（跟随系统启动）─────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/autostart/status',
    handler: (request, response) => {
      sendJson(response, 200, guard.status(portFromRequest(request)));
    },
  }), 'dsh-restart-autostart: autostart status route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/autostart/enable',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'enable requires a same-origin POST' });
        return;
      }
      await readBody(request);
      const port = portFromRequest(request);
      const result = guard.enable(port);
      sendJson(response, result.ok ? 200 : 500, { ...result, ...guard.status(port) });
    },
  }), 'dsh-restart-autostart: autostart enable route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/autostart/disable',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'disable requires a same-origin POST' });
        return;
      }
      await readBody(request);
      const port = portFromRequest(request);
      const result = guard.disable(port);
      sendJson(response, result.ok ? 200 : 500, { ...result, ...guard.status(port) });
    },
  }), 'dsh-restart-autostart: autostart disable route');

  // ── 一键升级（dsh 主程序）─────────────────────────────────────────────
  // 只读：前端在设置面板打开时轮询它，所以必须便宜（只读盘，不联网）。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/upgrade/status',
    handler: (_request, response) => {
      sendJson(response, 200, upgrade.status());
    },
  }), 'dsh-restart-autostart: upgrade status route');

  // 显式点「检查更新」才走这里：联网查询最长 10s，不能塞进轮询。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/upgrade/check',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'check requires a same-origin POST' });
        return;
      }
      await readBody(request);
      const result = await upgrade.check({ force: true });
      // check 内部已兜住异常，用 ok 字段表达成败；这里再叠一次最新状态省一次往返。
      sendJson(response, 200, { ...result, status: upgrade.status() });
    },
  }), 'dsh-restart-autostart: upgrade check route');

  // 发起升级：**必须立刻返回**。安装依赖可能耗时数分钟，同步等会把请求拖死，
  // 而前端不靠这个响应判断结果（它轮询 status，再靠 /health 等重启恢复）。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/upgrade/start',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'upgrade requires a same-origin POST' });
        return;
      }
      const body = await readJsonBody(request);
      const port = portFromRequest(request);
      const to = typeof body.to === 'string' && body.to !== '' ? body.to : null;
      // restart 由这里注入而不是在 upgrade/ 里 import：升级模块不该知道「怎么重启」，
      // 启动逻辑只保留在 manual/restart.js 一处。
      const result = upgrade.startUpgrade({ to, restart: () => { triggerRestart(port); } });
      sendJson(response, result.ok ? 202 : 409, { ...result, status: upgrade.status() });
    },
  }), 'dsh-restart-autostart: upgrade start route');

  // 已发布版本列表：只在用户打开「回滚」里的版本选择时才查（会联网）。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/upgrade/versions',
    handler: async (_request, response) => {
      sendJson(response, 200, await upgrade.versions());
    },
  }), 'dsh-restart-autostart: upgrade versions route');

  // 手动回滚：可指定版本（用户在版本选择里挑的），不指定则回到上一版。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/upgrade/rollback',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'rollback requires a same-origin POST' });
        return;
      }
      const body = await readJsonBody(request);
      const version = typeof body.version === 'string' && body.version !== '' ? body.version : null;
      const result = await upgrade.rollbackTo(version);
      sendJson(response, result.ok ? 200 : 500, { ...result, status: upgrade.status() });
    },
  }), 'dsh-restart-autostart: upgrade rollback route');

  // 退出安全模式：把被隔离的第三方 bundle 装回去。
  // 恢复 bundles 只有重启才生效，所以这里成功即顺手重启 —— 让「恢复插件」是**一次点击**，
  // 而不是「点恢复 → 再自己去点重启」。若恢复后仍起不来，guard 会再次判定进安全模式，
  // 用户拿到的是一个起得来的服务，而不是一个需要人工救砖的现场。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/upgrade/safe-mode/clear',
    handler: async (request, response) => {
      if (!isTrustedPost(request)) {
        sendJson(response, 403, { ok: false, error: 'clear safe mode requires a same-origin POST' });
        return;
      }
      const body = await readJsonBody(request);
      const port = portFromRequest(request);
      if (upgrade.isBusy()) {
        sendJson(response, 409, { ok: false, error: '升级或回滚进行中，请等待完成后再操作' });
        return;
      }
      // 允许只恢复、不重启（body.restart=false）：用户可先手动查看 profile 改成了什么。
      const shouldRestart = body.restart !== false;
      const result = upgrade.clearSafeMode();
      sendJson(response, result.ok ? 200 : 500, { ...result, restarting: result.ok && shouldRestart, status: upgrade.status() });
      if (result.ok && shouldRestart) triggerRestart(port);
    },
  }), 'dsh-restart-autostart: upgrade safe-mode clear route');

  // ── 企业微信远程链接推送 ────────────────────────────────────────────────
  // 新路由不套用 isTrustedPost：webServer.register 默认要求认证且 Connection
  // 已做同源检查，若再限制回环地址，https://dsh.wchros.cn 等远程页面将无法保存配置。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/wechat/status',
    handler: (_request, response) => {
      if (wechatService === null) {
        sendJson(response, 503, { ok: false, error: '企业微信服务尚未就绪' });
        return;
      }
      sendJson(response, 200, wechatService.status());
    },
  }), 'dsh-restart-autostart: wechat status route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/wechat/config',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: '该接口仅支持 POST 请求' });
        return;
      }
      if (wechatService === null) {
        sendJson(response, 503, { ok: false, error: '企业微信服务尚未就绪' });
        return;
      }
      const body = await readJsonBody(request);
      const result = wechatService.updateConfig(body);
      if (!result.ok) {
        sendJson(response, result.httpStatus ?? 400, { ok: false, error: result.error });
        return;
      }
      sendJson(response, 200, { ok: true, status: result.status });
    },
  }), 'dsh-restart-autostart: wechat config route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-restart-autostart/wechat/test',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: '该接口仅支持 POST 请求' });
        return;
      }
      if (wechatService === null) {
        sendJson(response, 503, { ok: false, error: '企业微信服务尚未就绪' });
        return;
      }
      await readBody(request);
      const result = await wechatService.sendTest();
      if (result.httpStatus !== undefined && result.httpStatus !== 200) {
        sendJson(response, result.httpStatus, { ok: false, error: result.error });
        return;
      }
      sendJson(response, 200, { ok: result.ok, error: result.error ?? null, status: result.status });
    },
  }), 'dsh-restart-autostart: wechat test route');

  // 路由注册完再启动推送（确保 webApp/webServer 已注入；拿不到公开地址回退 webServer.getOrigin()）。
  wechatService = wechat.setup(ctx);
}
