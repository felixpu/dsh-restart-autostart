/**
 * macOS 注册器：把 guard.js 注册为用户级 LaunchAgent。
 *
 * 用 LaunchAgent（~/Library/LaunchAgents）而非 LaunchDaemon：服务必须跑在用户登录
 * 会话里，才能拿到用户的 HOME、nvm 的 node、~/.dsh 配置；且装/卸都不必 sudo。
 *
 * 守护语义靠 plist 的 KeepAlive.SuccessfulExit=false 表达：
 *   退出码 0 → 视为正常结束，不重启（用户主动停止）；
 *   退出码非 0 → 视为崩溃，立即重启。
 * 与 guard.js 的退出码约定对应。
 *
 * @module dsh-restart-autostart/guard/service/launchd
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 平台标识。 */
export const platform = 'darwin';

/** 平台验证状态：macOS 已在真机验证。 */
export const verified = true;

/** LaunchAgents 目录。 */
const AGENT_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');

/**
 * 把命令输出压成一行 —— launchctl 的 stderr 常带换行和一句 "Try …" 提示，
 * 原样塞进 UI 提示会很难看。
 * @param text - 原始输出。
 * @returns 单行文本。
 */
function oneLine(text) {
  return text.trim().replace(/\s*\n\s*/g, ' ');
}

/**
 * 转义 plist XML 文本值（&、<、>、引号）。
 * @param value - 原始文本。
 * @returns 可安全嵌入 XML 的文本。
 */
function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 生成 launchd 的 Label（同时作为 plist 文件名）。
 *
 * 按端口生成而非固定名，同一台机器上的多个端口可并存且互不覆盖。
 * @param port - 服务端口。
 * @returns Label 字符串。
 */
export function unitId(port) {
  return `com.dsh.restartautostart.${port}`;
}

/**
 * plist 文件绝对路径。
 * @param port - 服务端口。
 * @returns plist 路径。
 */
export function plistPath(port) {
  return path.join(AGENT_DIR, `${unitId(port)}.plist`);
}

/**
 * 当前用户的 GUI 登录域（`gui/<uid>`）。
 *
 * LaunchAgent 必须显式注册到这个域：`launchctl load` 会把 job 注册到调用者当时所在的域，
 * 从 IDE / 编辑器的内嵌终端或其它 XPC 上下文启动时会落到别的域，导致「勾了自启」登录后
 * 却不生效。显式给域则无此问题。
 * @returns 域字符串；拿不到 uid 时为 null。
 */
function loginDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  return uid === null ? null : `gui/${uid}`;
}

/**
 * 单个 job 在域内的目标（`gui/<uid>/<label>`），供 bootout 使用。
 * @param port - 服务端口。
 * @returns 目标字符串；拿不到 uid 时为 null。
 */
function jobTarget(port) {
  const domain = loginDomain();
  return domain === null ? null : `${domain}/${unitId(port)}`;
}

/**
 * 把 bootstrap 失败翻译成可执行的说明。
 *
 * exit 5（EIO）不等于「plist 写错了」：plist 已落盘，`launchctl print <domain>` 也可读，
 * 只有写入被拒 —— 宿主由桌面应用 / IDE 拉起时进程不在登录域内，bootstrap 必然返回 5，
 * 这是环境限制，不是插件缺陷。
 *
 * 返回 ok:false（不复刻 `load` 的假成功），同时写清哪一半已达成、哪一半没有：
 *   - 「随系统重启」已兑现：plist 进了 ~/Library/LaunchAgents，下次登录自动加载；
 *   - 「本会话内即时生效（崩溃即拉起）」未生效，需换到具备登录域的宿主上下文。
 * @param out - `{ code, stdout, stderr }`。
 * @param domain - 登录域字符串。
 * @param plist - plist 绝对路径。
 * @returns 单行说明文本。
 */
function bootstrapFailure(out, domain, plist) {
  const raw = oneLine(out.stderr || out.stdout);
  if (out.code === 5) {
    // 这里刻意不贴原始 stderr：它既不说明原因又给出错误指引（与 root 无关），
    // 贴上去只会淹掉真正有用的补救命令。
    return (
      `条目已写入 ${plist}，但无法即时注册：${domain} 拒绝写入（EIO 5）。` +
      `常见原因是 dsh 宿主由桌面应用 / IDE 启动，进程不在登录域内。` +
      `「随系统重启」已生效于下次登录；若要在本次会话内立即生效，` +
      `请在系统「终端」里执行 launchctl bootstrap ${domain} ${plist}，再重启 dsh。`
    );
  }
  return `bootstrap 失败（exit ${out.code}）：${raw}`;
}

/**
 * 生成 plist 内容。
 *
 *   - ProgramArguments 直接调 node guard.js，不经 /bin/sh；
 *   - node 用 process.execPath，不硬编码 nvm 版本号；路径被删时由宿主侧
 *     {@link reconcile} 在下次宿主启动时回写纠正（守护自身起不来，无法自修）；
 *   - StandardOutPath/StandardErrorPath 指向插件自己的日志目录，与生产 guard.log 分开。
 * @param port - 服务端口。
 * @param options - `{ node, guard, logDir }` 绝对路径。
 * @returns plist XML 文本。
 */
export function plistContent(port, options) {
  const { node, guard, logDir } = options;
  // DSH_EXTRA_ARGS（如 --public-url / --trusted-host）由守护读取并追加到 dsh 启动参数；
  // 启用/回写都发生在宿主进程内，宿主的该环境变量需随模板持久化，否则「取消自启再启用」
  // 或 reconcile 回写时公网参数会被静默丢弃。
  const extraArgs = String(process.env.DSH_EXTRA_ARGS || '').trim();
  const envBlock = extraArgs === ''
    ? ''
    : `    <key>EnvironmentVariables</key>
    <dict>
        <key>DSH_EXTRA_ARGS</key>
        <string>${xmlEscape(extraArgs)}</string>
    </dict>
`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${unitId(port)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${node}</string>
        <string>${guard}</string>
        <string>--port</string>
        <string>${port}</string>
    </array>
${envBlock}    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>StandardOutPath</key>
    <string>${path.join(logDir, `autostart-${port}.out.log`)}</string>
    <key>StandardErrorPath</key>
    <string>${path.join(logDir, `autostart-${port}.err.log`)}</string>
</dict>
</plist>
`;
}

/**
 * 查询条目是否已注册（只读，不修改任何东西）。
 * @param port - 服务端口。
 * @returns 是否已注册。
 */
export function isRegistered(port) {
  return fs.existsSync(plistPath(port));
}

/**
 * 列出本机已存在的自启条目端口（只扫文件名，不读内容）。
 *
 * 用于清理端口漂移造成的堆积条目：多条条目开机时会各拉起一个守护，抢端口与凭据锁。
 * @returns 端口号数组（升序）。
 */
export function listPorts() {
  let names = [];
  try {
    names = fs.readdirSync(AGENT_DIR);
  } catch {
    return []; // 目录不存在 = 一个条目都没有
  }
  const ports = [];
  for (const name of names) {
    const match = name.match(/^com\.dsh\.restart\.(\d+)\.plist$/);
    if (match) ports.push(Number(match[1]));
  }
  return ports.sort((a, b) => a - b);
}

/**
 * 启用：写入 plist，并显式注册到 GUI 登录域。
 *
 * 用 `bootstrap <domain> <plist>` 而非 `load <plist>`：
 *   ① `load` 不带域，注册到哪取决于调用者上下文（见 {@link loginDomain}）；
 *   ② `load` 失败时退出码仍是 0，上层靠退出码判成败会静默误报「已启用」；
 *      `bootstrap` 失败返回 5，退出码可靠。
 * plist 一旦落盘就已决定「下次登录是否自启」，注册只影响「本会话是否即时生效」；
 * 注册失败时返回 ok:false，由 {@link bootstrapFailure} 说明原因与补救命令。
 * @param port - 服务端口。
 * @param options - `{ node, guard, logDir }` 绝对路径。
 * @param run - 同步执行命令的函数 `(cmd, args) => { code, stdout, stderr }`。
 * @returns `{ ok, detail }`。
 */
export function enable(port, options, run) {
  fs.mkdirSync(AGENT_DIR, { recursive: true });
  const domain = loginDomain();
  if (domain === null) {
    return { ok: false, detail: '无法确定登录域（process.getuid 不可用）' };
  }
  const plist = plistPath(port);
  fs.writeFileSync(plist, plistContent(port, options), 'utf8');
  // 先 bootout 同名旧条目，否则 bootstrap 会撞 "already bootstrapped"。
  // 条目不存在时 bootout 返回 3（No such process）—— 属正常，忽略。
  run('launchctl', ['bootout', jobTarget(port)]);
  const out = run('launchctl', ['bootstrap', domain, plist]);
  if (out.code !== 0) {
    return { ok: false, detail: bootstrapFailure(out, domain, plist) };
  }
  return { ok: true, detail: `已写入并注册到 ${domain}：${plist}` };
}

/**
 * 停用：从 GUI 登录域注销，并删除 plist。
 * @param port - 服务端口。
 * @param options - 未使用，仅为与另两平台保持统一签名。
 * @param run - 同步执行命令的函数。
 * @returns `{ ok, detail }`。
 */
export function disable(port, options, run) {
  const target = jobTarget(port);
  // 先注销再动文件：job 可能还加载着，而 plist 已被手删过。
  // 3 = No such process，表示本就没加载 —— 对「停用」而言已是目标状态，不算失败。
  if (target !== null) {
    const out = run('launchctl', ['bootout', target]);
    if (out.code !== 0 && out.code !== 3) {
      return {
        ok: false,
        detail: `bootout 失败（exit ${out.code}）：${oneLine(out.stderr || out.stdout)}`,
      };
    }
  }
  const plist = plistPath(port);
  if (!fs.existsSync(plist)) {
    return { ok: true, detail: '条目本就不存在' };
  }
  fs.rmSync(plist, { force: true });
  return { ok: true, detail: `已移除 ${plist}` };
}

/**
 * 从 plist 文本中取出 ProgramArguments 的前两项（node 与运行体路径）。
 *
 * 不引 XML 解析器：本文件的形状由 {@link plistContent} 独家生成，正则够用且零依赖。
 * @param text - plist 文本。
 * @returns `[node, guard]`；解析不出时为空数组。
 */
function readProgramArguments(text) {
  const array = text.match(/<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!array) return [];
  return [...array[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1].trim());
}

/**
 * 收敛条目：把已经失效的路径改回当前运行时的值。
 *
 * 旧 node 目录被删掉后，launchd 到点会去 exec 不存在的二进制，job 静默失败，
 * 而界面仍显示「已启用」。
 * 只修「记录值已不存在」这一种情况；记录值仍存在（如换了默认版本但旧版本还留着）
 * 一律不动，避免无意义的改写与 mtime 抖动。
 * @param port - 服务端口。
 * @param options - 期望的 `{ node, guard, logDir }` 绝对路径。
 * @param run - 同步执行命令的函数。
 * @returns `{ ok, changed, healed, detail }`；`healed` 为被回写的字段名。
 */
export function reconcile(port, options, run) {
  const plist = plistPath(port);
  let text;
  try {
    text = fs.readFileSync(plist, 'utf8');
  } catch {
    return { ok: true, changed: false, healed: [], detail: '条目不存在，无需收敛' };
  }
  const [node, guard] = readProgramArguments(text);
  const healed = [];
  if (node !== undefined && node !== options.node && !fs.existsSync(node)) healed.push('node');
  if (guard !== undefined && guard !== options.guard && !fs.existsSync(guard)) healed.push('guard');
  if (healed.length === 0) {
    return { ok: true, changed: false, healed: [], detail: '条目路径有效' };
  }

  // 回写直接复用 enable()：写文件 + 重新注册这两件事它已经做全，别在两处各写一遍。
  const result = enable(port, options, run);
  const detail =
    `条目里的 ${healed.join(' / ')} 路径已失效，已按当前值回写（node=${options.node}）` +
    (result.ok ? '' : `；但重新注册失败：${result.detail}`);
  return { ok: result.ok, changed: true, healed, detail };
}
