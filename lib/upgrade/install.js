/**
 * 主程序升级的落地动作 —— 备份、暂存安装、L1 校验、待验证状态、切换与回滚。
 *
 * 安全模型（这是整个功能的重点，改这里前先读完）：
 *
 *   dsh 的**主程序**（npm 全局包）与**插件树**（`~/.dsh/profiles/<name>`）在物理上
 *   是分开的。`npm i -g` 只替换主程序，插件目录一个字节都不会动。所以升级不会丢插件，
 *   真正的风险只有一个：**新主程序与某个第三方插件的 API 不再兼容，导致插件树加载失败、
 *   宿主起不来**。用户侧表现就是「点了一下升级，服务再也打不开了」。
 *
 *   ⚠️ 2026-12-18 事故教训（0.3.0-rc.3 → 0.3.0-rc.4）：
 *   npm 全局安装会**一开始**就把现网 `@deepseek-ai/dsh` 改名为同级的 `.dsh-<hash>`
 *   （retire），等下载解包完成才移回新树。也就是说安装全程现网路径是缺失/半成品的；
 *   旧实现直接对现网前缀执行 `npm install -g`，一旦安装超时被 SIGKILL 或宿主在安装/回滚
 *   期间重启，新宿主就会从半成品树启动（日志出现 dsh 版本不一致、插件包 ENOENT）。
 *   更糟的是旧回滚只备份代码（跳过 node_modules），回滚又要靠 npm 联网重装 —— 恰恰在
 *   网络最差的时候最需要它；且回滚跑在宿主进程里，宿主一重启回滚就被腰斩。
 *
 *   因此现在的流程是「**暂存安装 + 一次交换**」：
 *     ① **暂存安装**：`npm install -g … --prefix <prefix>/.dsh-restart-stage-<ts>`。
 *        装到隔离前缀里，运行中的主程序目录从头到尾不被 npm 触碰；失败/超时只需删
 *        暂存目录，现网原样不动。
 *     ② **stage 内 L1 校验**：对暂存树跑 `node <stage>/…/lib/bin.js --version`，必须等于目标版本。
 *     ③ **写 pending 状态**（「这次升级还没被证实健康」），再做**交换**：
 *        现网旧树整体 rename 进 `backupDir/dsh`（此时备份才是完整树，含 node_modules），
 *        暂存新树 rename 到现网路径；再确保 `bin/dsh` 软链指向该入口。
 *        同一文件系统内 rename 是瞬间的，窗口从「好几分钟」缩到微秒级。
 *     ④ 重启宿主；新宿主加载到本插件 `apply()` 时由 `reconcileAfterBoot` 对 pending 判真。
 *        - 新宿主反复起不来 ⇒ guard 读到 pending ⇒ 先安全模式，仍不行则**离线交换回旧树**
 *          （`restoreFullBackup`），不再需要 npm、也不再怕断网/超时；
 *        - 若旧版本仍能启动（交换未发生或已换回）⇒ reconcile 见版本不符，清 pending 并报失败。
 *
 *   旧式备份（无 node_modules 的纯代码副本）与「仅记录」目标仍兼容：回滚时改为
 *   **暂存安装旧版 + 同样交换**，同样不原地改现网树。
 *
 * @module dsh-restart-autostart/upgrade/install
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { HOME_DIR, PKG, dshPackageDir, localVersion, prefixDir } from './version.js';

/** 备份根目录。 */
export const BACKUP_DIR = path.join(HOME_DIR, 'backups');

/**
 * 「升级待验证」状态文件。
 *
 * ⚠️ 这个路径与格式被 `guard/guard.js` **逐字复制**了一份（它是单文件运行体，
 * 由 guard/index.js 拷到 ~/.dsh-restart-autostart/guard.mjs 交给 launchd 执行，
 * 不能 import 本地模块）。改这里的文件名或字段名，必须同步改 guard.js 里那份，
 * 否则自动回滚会读不到状态，安全网直接失效。
 */
export const PENDING_FILE = path.join(HOME_DIR, 'upgrade-pending.json');

/** 保留的备份份数，超出后删最旧的。 */
const KEEP_BACKUPS = 3;

/**
 * npm 安装超时。2026-12-18 实测：rc.3→rc.4 仅拉包就超过 6 分钟（单个 tarball 41s），
 * 前一次成功升级也用了 5 分 09 秒；旧值 6 分钟把正常安装拦腰杀掉，正是事故导火索。
 * 给到 30 分钟，并允许用环境变量覆盖（测试/排障）。
 */
const DEFAULT_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/** 为什么这里需要环境变量名都集中在文件顶部：测试与文档只依赖这几个入口。 */
export const INSTALL_TIMEOUT_ENV = 'DSH_RESTART_INSTALL_TIMEOUT_MS';

/**
 * 计算本次安装的超时上限（毫秒）。
 * @returns 正数毫秒值。
 */
export function installTimeoutMs() {
  const raw = Number(process.env[INSTALL_TIMEOUT_ENV]);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_INSTALL_TIMEOUT_MS;
}

/**
 * 执行一个子进程并收集输出（带超时与输出上限）。
 *
 * 超时后会先 SIGKILL 再等它真正 close（最多 5s）才 resolve：旧实现 kill 完立刻返回，
 * 残留的 npm 子进程还会和后续回滚并发抢同一个目录。`timedOut` 单独返回，供上层给出
 * 「安装超时」而不是笼统的「npm 安装失败」。
 *
 * @param command - 可执行文件。
 * @param args - 参数数组。
 * @param options - `{ timeoutMs, env }`。
 * @returns `{ ok, code, timedOut, output }`；`output` 是 stdout+stderr 合并后的尾部。
 */
function runProcess(command, args, { timeoutMs = 60000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (error) {
      resolve({ ok: false, code: -1, timedOut: false, output: String(error && error.message ? error.message : error) });
      return;
    }

    let output = '';
    const collect = (chunk) => {
      output += chunk;
      // 只留尾部：npm 的成功日志能刷几千行，没必要全存内存。
      if (output.length > 200000) output = output.slice(-100000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    let settled = false;
    let timedOut = false;
    let timer = null;
    let graceTimer = null;
    const finish = (ok, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({ ok, code, timedOut, output });
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      // 等 close；万一子进程卡在不可中断状态，最多再等 5s 就放弃。
      graceTimer = setTimeout(() => finish(false, -1), 5000);
    }, timeoutMs);

    child.on('error', (error) => {
      output += `\n${error && error.message ? error.message : String(error)}`;
      finish(false, -1);
    });
    child.on('close', (code) => finish(!timedOut && code === 0, code ?? -1));
  });
}

/**
 * 定位 npm 的 CLI 入口，优先用**目标前缀自带的那一份**。
 *
 * 用 PATH 上的 `npm` 有两个隐患：它可能属于另一个 node 运行时（装出来的 bin 软链
 * 会指向错误的 node），也可能被 IDE / 桌面应用拉起的残缺 PATH 挡住而根本找不到。
 * 直接用「当前 node + 该前缀的 npm-cli.js」两个隐患都没有。
 *
 * @param prefix - 全局前缀（默认当前宿主前缀）。
 * @returns `{ command, args, found }`：found 为 false 时退化成 PATH 上的 npm。
 */
function npmCli(prefix = prefixDir()) {
  const cli = path.join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  try {
    if (fs.statSync(cli).isFile()) {
      return { command: process.execPath, args: [cli], found: true, prefix };
    }
  } catch {
    // 该前缀没有 npm（例如用 corepack / pnpm 装的）：走回退分支。
  }
  return { command: 'npm', args: [], found: false, prefix };
}

/**
 * 构造装包用的环境。
 *
 * 只删两个**会真正改变运行时行为**的变量，其余原样保留（用户自己的 registry、
 * 代理、npmrc 都该照旧生效 —— 升级要联网，把代理删了反而装不动）：
 *   - `NODE_OPTIONS`：从 IDE / Agent shell 继承来的可能是 `--require <某 shim>`，
 *     那个 shim 依赖外部上下文，塞给 npm 的 node 进程会直接崩；
 *   - `ELECTRON_RUN_AS_NODE`：只对 Electron 有意义，留着会让 node 分支行为异常。
 *
 * @returns 供 spawn 使用的环境对象。
 */
function installEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/**
 * 备份主程序代码。
 *
 * 升级开始前先做一份**纯代码**备份（~120KB，跳过 node_modules），它只是「交换前的
 * 便宜保险」；真正用于离线回滚的完整树备份是在 `swapIn` 时把现网旧目录整体 rename
 * 进同一个 `backupDir/dsh`（含 node_modules）。是否完整由 `isFullBackup` 按
 * `dsh/node_modules` 是否存在判断。
 *
 * @param version - 当前版本（写进目录名，回滚时直接用）。
 * @returns 备份目录绝对路径。
 */
export function backup(version) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_DIR, `dsh-${version}-${stamp}`);
  const source = dshPackageDir();

  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(source, path.join(dir, 'dsh'), {
    recursive: true,
    dereference: false,
    filter: (item) => path.basename(item) !== 'node_modules',
  });

  pruneBackups();
  return dir;
}

/** 只保留最近 {@link KEEP_BACKUPS} 份备份，避免长期占用磁盘。 */
function pruneBackups() {
  try {
    const entries = fs.readdirSync(BACKUP_DIR)
      .filter((entry) => entry.startsWith('dsh-'))
      .map((entry) => {
        const full = path.join(BACKUP_DIR, entry);
        return { full, at: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.at - a.at);
    for (const stale of entries.slice(KEEP_BACKUPS)) {
      fs.rmSync(stale.full, { recursive: true, force: true });
    }
  } catch {
    // 清理失败不影响升级。
  }
}

/**
 * 备份目录里是否是一棵**完整**的主程序树（含 node_modules）。
 *
 * 这是新旧流程的判别依据：新流程在交换瞬间把整棵旧树移进 `backupDir/dsh`，因此
 * 有 node_modules；旧版 backup() 只复制代码，没有 node_modules。
 *
 * @param backupDir - 备份目录（可空/不存在）。
 * @returns 是否为完整树备份。
 */
export function isFullBackup(backupDir) {
  if (typeof backupDir !== 'string' || backupDir === '') return false;
  try {
    return fs.statSync(path.join(backupDir, 'dsh', 'node_modules')).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 移动目录（优先同文件系统 rename，跨卷时退化为复制后删除）。
 * @param from - 源目录。
 * @param to - 目标路径（调用方保证目标不存在或已清理）。
 */
function moveDir(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error;
  }
  try {
    fs.cpSync(from, to, { recursive: true, dereference: false });
    fs.rmSync(from, { recursive: true, force: true });
  } catch (error) {
    // 跨卷复制失败会留下半截目标目录；清掉它再把错误抛给上层，别让半成品冒充完整树。
    try { fs.rmSync(to, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
    throw error;
  }
}

/** 暂存目录名前缀。只清理本插件自己创建的这种目录。 */
const STAGE_PREFIX = '.dsh-restart-stage-';

/**
 * 清理一次暂存安装的目录；不是本插件 stage 命名的一律拒绝，避免误删。
 * @param stageRoot - 暂存前缀根目录。
 */
export function cleanupStage(stageRoot) {
  if (typeof stageRoot !== 'string' || stageRoot === '') return;
  if (!path.basename(stageRoot).startsWith(STAGE_PREFIX)) return;
  try {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  } catch {
    // 清不掉不影响主流程；下次安装前 sweepStages 还会再清。
  }
}

/**
 * 清掉遗留的旧暂存目录（上次进程被强杀等），只清 1 小时前的。
 * @param prefix - 全局前缀。
 */
function sweepStages(prefix) {
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(prefix)) {
      if (!entry.startsWith(STAGE_PREFIX)) continue;
      const full = path.join(prefix, entry);
      try {
        const stat = fs.statSync(full);
        if (!stat.isDirectory()) continue;
        if (now - stat.mtimeMs < 60 * 60 * 1000) continue;
        fs.rmSync(full, { recursive: true, force: true });
      } catch {
        // 跳过单个异常条目。
      }
    }
  } catch {
    // prefix 读不到等：忽略。
  }
}

/**
 * 确保 `<prefix>/bin/dsh` 软链指向现网主程序入口。
 *
 * 用暂存安装后 npm 从未碰过现网的 bin 软链，正常无需改动；这里只做「自愈」：
 * 若旧事故留下了被移走的软链/指向错误，就补建一条相对目标相同的软链。
 * Windows/无权限等环境忽略失败（不影响 node 直接用绝对路径启动）。
 * @param prefix - 全局前缀。
 */
function ensureBinLink(prefix) {
  const expected = path.join('..', 'lib', 'node_modules', ...PKG.split('/'), 'lib', 'bin.js');
  const link = path.join(prefix, 'bin', 'dsh');
  const entry = path.join(prefix, 'lib', 'node_modules', ...PKG.split('/'), 'lib', 'bin.js');
  try {
    let fine = false;
    try {
      const stat = fs.lstatSync(link);
      if (stat.isSymbolicLink() && fs.readlinkSync(link) === expected && fs.existsSync(entry)) fine = true;
    } catch {
      // 不存在或读不了：走重建。
    }
    if (fine) return;
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try { fs.rmSync(link, { force: true }); } catch { /* 忽略 */ }
    fs.symlinkSync(expected, link);
  } catch {
    // 自愈失败不阻断升级。
  }
}

/**
 * 安装指定版本到**隔离的暂存前缀**。
 *
 * 不会创建/修改/删除现网前缀里的任何主程序文件（npm 只在 `stageRoot` 里 retire 文件）。
 * 成功时保留 `stageRoot` 供调用方校验并 `swapIn`，之后必须 `cleanupStage(stageRoot)`；
 * 失败或超时时本函数自己清理暂存目录。
 *
 * @param version - 目标版本。
 * @param options - `{ prefix, timeoutMs }`（测试/排障可覆盖）。
 * @returns `{ ok, code, timedOut, output, prefix, stageRoot, stagePkgDir, timeoutMs }`。
 */
export async function installStaged(version, options = {}) {
  const prefix = typeof options.prefix === 'string' && options.prefix !== '' ? options.prefix : prefixDir();
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : installTimeoutMs();
  const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const stageRoot = path.join(prefix, `${STAGE_PREFIX}${stamp}`);
  const stagePkgDir = path.join(stageRoot, 'lib', 'node_modules', ...PKG.split('/'));
  let ok = false;
  try {
    sweepStages(prefix);
    fs.mkdirSync(stageRoot, { recursive: true });
    const cli = npmCli(prefix);
    const args = [
      ...cli.args,
      'install', '-g', `${PKG}@${version}`,
      '--prefix', stageRoot,
      '--no-audit', '--no-fund', '--no-update-notifier',
    ];
    const result = await runProcess(cli.command, args, { timeoutMs, env: installEnv() });
    const complete = fs.existsSync(path.join(stagePkgDir, 'package.json'));
    ok = result.ok && complete;
    return {
      ok,
      code: result.code,
      timedOut: result.timedOut,
      output: result.output,
      prefix,
      stageRoot,
      stagePkgDir,
      timeoutMs,
    };
  } catch (error) {
    return {
      ok: false,
      code: -1,
      timedOut: false,
      output: String(error && error.message ? error.message : error),
      prefix,
      stageRoot: '',
      stagePkgDir: '',
      timeoutMs,
    };
  } finally {
    if (!ok) cleanupStage(stageRoot);
  }
}

/**
 * L1 校验：`dsh --version` 必须等于期望版本。
 *
 * 这一层只证明「这棵树能被这一版 node 跑起来、入口与 app-boot 版本对得上」，
 * **不证明**插件树能加载 —— 后者要靠重启后的真实启动。
 *
 * @param expect - 期望版本；传 null 只要求命令成功。
 * @param pkgDir - 要校验的主程序包目录（默认现网目录；暂存安装传 stagePkgDir）。
 * @returns `{ ok, detail }`。
 */
export async function verifyL1(expect, pkgDir = dshPackageDir()) {
  const bin = path.join(pkgDir, 'lib', 'bin.js');
  const result = await runProcess(process.execPath, [bin, '--version'], { timeoutMs: 30000 });
  const got = result.output.trim();
  if (!result.ok) {
    return { ok: false, detail: `dsh --version 失败（exit ${result.code}）：${got.slice(0, 300)}` };
  }
  if (typeof expect === 'string' && expect !== '' && got !== expect) {
    return { ok: false, detail: `期望 ${expect}，实际 ${got}` };
  }
  return { ok: true, detail: got };
}

/**
 * 把校验通过的暂存树与现网树做一次**交换**。
 *
 * 步骤：清掉升级前的纯代码备份 → 现网旧树整体 rename 进 `backupDir/dsh`（完整树）→
 * 暂存新树 rename 到现网路径；第二步失败则把旧树移回现网。此函数只做同步文件操作，
 * 调用前必须已经 `writePending`（崩溃时 guard/下次启动能据此判定）。
 *
 * @param options - `{ backupDir, stagePkgDir, fromVersion, prefix }`。
 * @returns `{ ok, detail }`。
 */
export function swapIn({ backupDir, stagePkgDir, fromVersion = null, prefix = prefixDir() } = {}) {
  const live = path.join(prefix, 'lib', 'node_modules', ...PKG.split('/'));
  const tree = path.join(backupDir, 'dsh');
  try {
    if (typeof backupDir !== 'string' || backupDir === '') throw new Error('缺少备份目录');
    if (typeof stagePkgDir !== 'string' || !fs.existsSync(path.join(stagePkgDir, 'package.json'))) {
      throw new Error(`暂存安装缺少主程序包：${stagePkgDir}`);
    }
    if (!fs.existsSync(path.join(live, 'package.json'))) {
      throw new Error(`现网主程序目录不可用：${live}`);
    }
    // 先把升级前做的纯代码副本换掉：接下来的 dsh 必须是完整旧树。
    if (fs.existsSync(tree)) fs.rmSync(tree, { recursive: true, force: true });
    moveDir(live, tree);
    try {
      moveDir(stagePkgDir, live);
    } catch (error) {
      // 新树没搬进去：把旧树原样移回现网，保持可运行。
      try { moveDir(tree, live); } catch { /* 交回上层报错 */ }
      throw error;
    }
    ensureBinLink(prefix);
    return { ok: true, detail: `已切换到 ${fromVersion || '新版本'}；旧版本完整保留在 ${tree}` };
  } catch (error) {
    return { ok: false, detail: error && error.message ? error.message : String(error) };
  }
}

/**
 * 用本地**完整树备份**离线恢复旧版本（guard 自动回滚与手动回滚共用同一语义）。
 *
 * 先把现网（坏掉的）树移进 `backupDir/dsh-rolled-back-<stamp>`，再把 `backupDir/dsh`
 * 移回现网；用 `verifyL1` 校验版本。校验失败则把两边换回去，现场不留半成品。
 *
 * @param backupDir - 含完整树 dsh 的备份目录。
 * @param expectVersion - 期望恢复到的版本。
 * @param options - `{ prefix }`。
 * @returns `{ ok, detail }`。
 */
export async function restoreFullBackup(backupDir, expectVersion, options = {}) {
  const prefix = typeof options.prefix === 'string' && options.prefix !== '' ? options.prefix : prefixDir();
  const live = path.join(prefix, 'lib', 'node_modules', ...PKG.split('/'));
  const tree = path.join(backupDir, 'dsh');
  if (!isFullBackup(backupDir)) {
    return { ok: false, detail: '该备份不是完整树（缺少 dsh/node_modules），无法离线恢复' };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const displaced = path.join(backupDir, `dsh-rolled-back-${stamp}`);
  let movedLive = false;
  let movedBackup = false;
  try {
    if (fs.existsSync(live)) {
      moveDir(live, displaced);
      movedLive = true;
    }
    try {
      moveDir(tree, live);
      movedBackup = true;
    } catch (error) {
      if (movedLive) {
        try { moveDir(displaced, live); } catch { /* 尽力而为 */ }
      }
      throw error;
    }
    const verified = await verifyL1(expectVersion, live);
    if (!verified.ok) {
      // 恢复出来的树通不过 L1：换回交换前的状态，不把用户留在更坏的位置。
      try {
        moveDir(live, tree);
        movedBackup = false;
        if (movedLive) moveDir(displaced, live);
      } catch {
        // 回退也失败：把已发生的事写进 detail。
      }
      return { ok: false, detail: `恢复后 L1 校验失败：${verified.detail}` };
    }
    if (movedLive) {
      try { fs.rmSync(displaced, { recursive: true, force: true }); } catch { /* 残留不影响运行 */ }
    }
    ensureBinLink(prefix);
    return { ok: true, detail: `已用本地完整备份恢复 ${expectVersion}；L1 通过（${verified.detail}）` };
  } catch (error) {
    // 极端失败：尽量恢复原状。
    if (movedBackup) { try { moveDir(live, tree); } catch { /* 忽略 */ } }
    if (movedLive) { try { moveDir(displaced, live); } catch { /* 忽略 */ } }
    return { ok: false, detail: `恢复完整备份失败：${error && error.message ? error.message : String(error)}` };
  }
}

/**
 * 读 pending 状态。读不到或格式不对返回 null。
 * @returns `{ from, to, prefix, backupDir, at }` 或 null。
 */
export function readPending() {
  try {
    const data = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
    if (typeof data.to !== 'string' || typeof data.from !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * 写入 pending 状态（「这次升级还没被证实」）。
 * 在 `swapIn` **之前**写：交换中/交换后宿主起不来时，guard 都靠它触发回滚。
 * @param pending - 状态对象。
 */
export function writePending(pending) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(PENDING_FILE, `${JSON.stringify(pending, null, 2)}\n`, 'utf8');
}

/** 清除 pending 状态（升级已被证实健康，或已回滚）。 */
export function clearPending() {
  try {
    fs.rmSync(PENDING_FILE, { force: true });
  } catch {
    // 清不掉也无害：下次 apply 会再判一次版本是否匹配。
  }
}

/**
 * 把主程序回滚到 `pending.from`（升级失败收尾 / 用户手动回滚都走这里）。
 *
 * 两条路径，都不原地改运行中的树：
 *   1. 备份是完整树（新流程）⇒ `restoreFullBackup` 离线交换，毫秒级，不联网。
 *   2. 旧式纯代码备份 / 仅有升级记录 ⇒ 先 `installStaged(from)` 从 npm 装到暂存前缀，
 *      校验通过后按同样方式交换（当前版本会被完整备份下来，方便再回滚回去）。
 *
 * @param pending - `{ from, to?, prefix?, backupDir? }`。
 * @returns `{ ok, detail, version }`。
 */
export async function rollback(pending) {
  const from = pending && typeof pending.from === 'string' ? pending.from : '';
  const backupDir = pending && typeof pending.backupDir === 'string' ? pending.backupDir : '';
  if (from === '') return { ok: false, detail: '回滚记录缺少目标版本', version: localVersion() };
  // 一切对「现网」目录的读写都以当前宿主推导出的 prefix 为准（与 backup()/localVersion()/
  // verifyL1() 默认值同源）。pending.prefix 可能是旧 node 版本留下的过期值，不能拿它
  // 去装/验另一棵前缀，否则测试里靠环境变量注入的 prefix 也会和 pending 对不上。
  const prefix = prefixDir();

  let result;
  if (backupDir !== '' && isFullBackup(backupDir)) {
    result = await restoreFullBackup(backupDir, from, { prefix });
  } else {
    const installed = await installStaged(from, { prefix });
    if (!installed.ok) {
      result = {
        ok: false,
        detail: installed.timedOut
          ? `回滚失败：npm 安装 ${from} 超时`
          : `回滚失败：无法从 npm 安装 ${from}`,
      };
    } else {
      const verified = await verifyL1(from, installed.stagePkgDir);
      if (!verified.ok) {
        cleanupStage(installed.stageRoot);
        result = { ok: false, detail: `回滚失败：暂存安装校验不通过（${verified.detail}）` };
      } else {
        const current = localVersion();
        let newBackup = '';
        try {
          newBackup = backup(current || from);
        } catch {
          newBackup = path.join(BACKUP_DIR, `dsh-${current || from}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
          fs.mkdirSync(newBackup, { recursive: true });
        }
        const swapped = swapIn({
          backupDir: newBackup,
          stagePkgDir: installed.stagePkgDir,
          fromVersion: from,
          prefix,
        });
        cleanupStage(installed.stageRoot);
        if (!swapped.ok) {
          result = { ok: false, detail: `回滚失败：切换主程序失败（${swapped.detail}）` };
        } else {
          // 交换后再验一次现网；不通过就用刚备份的当前版本换回去。
          const live = await verifyL1(from);
          if (live.ok) {
            result = { ok: true, detail: `已从 npm 暂存安装并切换到 ${from}；L1 通过（${live.detail}）` };
          } else if (current !== '' && isFullBackup(newBackup)) {
            const reversed = await restoreFullBackup(newBackup, current, { prefix });
            result = {
              ok: false,
              detail: `回滚后 L1 校验失败（${live.detail}）；${reversed.ok ? `已换回 ${current}` : `换回 ${current} 也失败：${reversed.detail}`}`,
            };
          } else {
            result = { ok: false, detail: `回滚后 L1 校验失败（${live.detail}）` };
          }
        }
      }
    }
  }

  if (result.ok) clearPending();
  return { ...result, version: localVersion() };
}
