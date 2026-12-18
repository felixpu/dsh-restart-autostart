/**
 * 升级安装 / 回滚回归测试 —— 用临时 HOME、临时 prefix、PATH 前置假 npm 隔离验证。
 *
 * 背景：2026-12-18 的事故里，`npm i -g` 在原地 retire 了运行中的主程序树，
 * 超时 SIGKILL 后留下半装树；回滚又依赖断网环境里不可用的 npm；回滚期间 phase=failed
 * 让 isBusy() 为 false，外部重启杀掉了正在回滚的宿主。修复后的设计是：
 *   备份 → 隔离暂存安装（不动现网）→ stage 内 L1 → 写 pending → 交换完整旧树 → 重启；
 *   回滚优先用完整树备份离线恢复；rolling-back 也算活跃阶段，/restart 返回 409。
 *
 * 本文件不碰真实 dsh、不碰 ~/.dsh-restart-autostart、不碰真实端口：
 *   - 每个用例在独立子进程里跑（模块级 HOME_DIR/PENDING_FILE 在 import 时求值）；
 *   - HOME 指向临时目录；DSH_RESTART_PREFIX_DIR 指向临时 prefix；
 *   - PATH 前置 test/fixtures/fake-npm.sh 的副本，所有写操作只发生在临时目录；
 *   - 假 npm 还有一道 --prefix 白名单闸，旧实现若忽略环境变量也写不到真实前缀。
 *
 * 跑法：node test/upgrade-install.test.mjs
 * 每个检查输出 PASS/FAIL；任一用例失败或子进程异常退出，整体退出码非 0。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const FAKE_NPM_SRC = path.join(HERE, 'fixtures', 'fake-npm.sh');

const OLD_VERSION = '0.3.0-rc.3';
const NEW_VERSION = '0.3.0-rc.4';

const HOME_SUBDIR = '.dsh-restart-autostart';
const PENDING_REL = ['upgrade-pending.json'];
const LAST_REL = ['upgrade-last.json'];
const LOG_REL = ['logs', 'upgrade.log'];
const BACKUPS_REL = ['backups'];

const ROUTE_RESTART = '/dsh-restart-autostart/restart';
const ROUTE_UPGRADE_START = '/dsh-restart-autostart/upgrade/start';

function moduleUrl(relative) {
  return pathToFileURL(path.join(REPO, relative)).href;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeoutMs = 6000, intervalMs = 20, label = 'waitFor' } = {}) {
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
  const suffix = lastError ? `（最后错误：${lastError.message}）` : '';
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${suffix}`);
}

// ── 沙箱与包树 ────────────────────────────────────────────────────────────────

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function liveRoot(prefix) {
  return path.join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
}

function packDir(root) {
  return path.join(root, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
}

/** 造一棵指定版本的完整 dsh 包树（旧版额外带 legacy-marker 与 some-old-dep）。 */
function createTree(prefix, version, { legacy = false } = {}) {
  const pkgDir = liveRoot(prefix);
  const bootDir = path.join(pkgDir, 'node_modules', '@deepseek-ai', 'dsh-app-boot');
  const depDir = path.join(pkgDir, 'node_modules', 'some-old-dep');
  fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
  fs.mkdirSync(bootDir, { recursive: true });
  fs.mkdirSync(depDir, { recursive: true });

  writeJson(path.join(pkgDir, 'package.json'), { name: '@deepseek-ai/dsh', version });
  fs.writeFileSync(path.join(pkgDir, 'lib', 'bin.js'), `console.log(${JSON.stringify(version)});\n`, 'utf8');
  writeJson(path.join(bootDir, 'package.json'), {
    name: '@deepseek-ai/dsh-app-boot',
    version,
    tree: legacy ? 'old' : 'mock',
  });
  writeJson(path.join(depDir, 'package.json'), { name: 'some-old-dep', version: '1.2.3' });
  if (legacy) {
    fs.writeFileSync(path.join(pkgDir, 'lib', 'legacy-marker.txt'), 'old-tree-only\n', 'utf8');
  }
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  try { fs.rmSync(path.join(prefix, 'bin', 'dsh'), { force: true }); } catch { /* 忽略 */ }
  fs.symlinkSync('../lib/node_modules/@deepseek-ai/dsh/lib/bin.js', path.join(prefix, 'bin', 'dsh'));
  return pkgDir;
}

function treeSnapshot(dir) {
  const out = {};
  const walk = (base) => {
    const entries = fs.readdirSync(base, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(base, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isSymbolicLink()) {
        out[rel] = `symlink:${fs.readlinkSync(full)}`;
      } else if (entry.isDirectory()) {
        out[rel] = 'dir';
        walk(full);
      } else if (entry.isFile()) {
        out[rel] = `file:${hashFile(full)}`;
      }
    }
  };
  walk(dir);
  return out;
}

function sameSnapshot(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function snapshotDiff(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs = [];
  for (const key of keys) {
    if (a[key] !== b[key]) diffs.push(`${key}: ${a[key] ?? '<无>'} → ${b[key] ?? '<无>'}`);
    if (diffs.length >= 6) break;
  }
  return diffs.join('; ');
}

function stageDirs(prefix) {
  try {
    return fs.readdirSync(prefix, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('.dsh-restart-stage-'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function runVersion(pkgDir) {
  const result = spawnSync(process.execPath, [path.join(pkgDir, 'lib', 'bin.js'), '--version'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (result.status !== 0) return `exit:${result.status}:${(result.stderr || '').trim()}`;
  return result.stdout.trim();
}

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upgrade-test-'));
  const home = path.join(root, 'home');
  const prefix = path.join(root, 'prefix');
  const binDir = path.join(root, 'bin');
  const state = path.join(root, 'state');
  for (const dir of [home, prefix, binDir, state]) fs.mkdirSync(dir, { recursive: true });

  const npmPath = path.join(binDir, 'npm');
  fs.copyFileSync(FAKE_NPM_SRC, npmPath);
  fs.chmodSync(npmPath, 0o755);

  createTree(prefix, OLD_VERSION, { legacy: true });

  // 清掉可能从外部继承的注入变量，再写入本用例专用的环境。
  for (const key of [
    'DSH_RESTART_INSTALL_TIMEOUT_MS',
    'FAKE_NPM_MODE_FILE',
    'FAKE_NPM_STARTED_FILE',
    'FAKE_NPM_WRONG_VERSION',
    'FAKE_NPM_SLEEP_MS',
    'FAKE_NPM_HANG_SECONDS',
  ]) {
    delete process.env[key];
  }

  const homeDir = path.join(home, HOME_SUBDIR);
  const sandbox = {
    root,
    home,
    prefix,
    binDir,
    state,
    homeDir,
    live: liveRoot(prefix),
    npmLog: path.join(state, 'npm.log'),
    startedFile: path.join(state, 'started'),
    modeFile: path.join(state, 'mode.txt'),
    pendingFile: path.join(homeDir, ...PENDING_REL),
    lastFile: path.join(homeDir, ...LAST_REL),
    logFile: path.join(homeDir, ...LOG_REL),
    backupRoot: path.join(homeDir, ...BACKUPS_REL),
    oldSnapshot: null,
    oldBinHash: null,
  };
  sandbox.oldSnapshot = treeSnapshot(sandbox.live);
  sandbox.oldBinHash = hashFile(path.join(sandbox.live, 'lib', 'bin.js'));

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.DSH_RESTART_PREFIX_DIR = prefix;
  process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH || ''}`;
  process.env.FAKE_NPM_LOG = sandbox.npmLog;
  process.env.FAKE_NPM_ALLOWED_ROOT = prefix;
  process.env.FAKE_NPM_MODE = 'ok';
  process.env.FAKE_NPM_STARTED_FILE = sandbox.startedFile;
  return sandbox;
}

function readNpmLog(sb) {
  const text = readText(sb.npmLog);
  return text === '' ? [] : text.split('\n').filter((line) => line !== '');
}

function npmCallCount(sb) {
  return readNpmLog(sb).length;
}

// ── 模块加载（必须在设置好临时 HOME / PATH 之后） ─────────────────────────────

const loadedModules = new Map();

async function loadModule(key, relative) {
  if (!loadedModules.has(key)) {
    loadedModules.set(key, await import(moduleUrl(relative)));
  }
  return loadedModules.get(key);
}

async function requireNewSeams(sb) {
  const versionMod = await loadModule('version', 'lib/upgrade/version.js');
  const installMod = await loadModule('install', 'lib/upgrade/install.js');
  const actualPrefix = versionMod.prefixDir();
  if (actualPrefix !== sb.prefix) {
    throw new Error(
      `前置条件不满足：prefixDir()=${actualPrefix}，未采用 DSH_RESTART_PREFIX_DIR=${sb.prefix}（旧实现预期在这里 red；未执行任何安装动作）`,
    );
  }
  if (typeof installMod.installStaged !== 'function') {
    throw new Error('前置条件不满足：lib/upgrade/install.js 未导出 installStaged（旧实现预期在这里 red）');
  }
  if (typeof installMod.verifyL1 !== 'function') {
    throw new Error('前置条件不满足：lib/upgrade/install.js 未导出 verifyL1');
  }
  if (typeof installMod.isFullBackup !== 'function') {
    throw new Error('前置条件不满足：lib/upgrade/install.js 未导出 isFullBackup');
  }
  return { versionMod, installMod };
}

async function importUpgrade() {
  return loadModule('upgrade', 'lib/upgrade/index.js');
}

// ── 假 request / response（用于直接调用 lib/index.js 注册的 route handler） ───

function makeFakeRequest({ method = 'POST', body = '', headers = {} } = {}) {
  const stream = new Readable({ read() { /* 由下方 push 提供数据 */ } });
  stream.method = method;
  stream.headers = { host: '127.0.0.1:39999', ...headers };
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
  if (!route) throw new Error(`路由未注册：${routePath}`);
  const response = createFakeResponse();
  await route.handler(makeFakeRequest(options), response);
  let json = null;
  try { json = JSON.parse(response.body); } catch { /* 非 JSON 保持 null */ }
  return {
    status: response.statusCode,
    body: response.body,
    headers: response.responseHeaders,
    json,
  };
}

async function setupRoutes(sb) {
  const indexMod = await loadModule('index', 'lib/index.js');
  const routes = new Map();
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => {};
      },
    },
    effect(fn) {
      fn();
      return () => {};
    },
  };
  indexMod.apply(ctx);
  return { indexMod, routes, ctx };
}

// ── 用例 ──────────────────────────────────────────────────────────────────────

/** 1) installStaged 期间现网树完全不被改动，且跑在隔离 stage 前缀里。 */
async function case1StagedInstallUntouched(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const liveBefore = treeSnapshot(sb.live);
  const binLinkBefore = fs.readlinkSync(path.join(sb.prefix, 'bin', 'dsh'));

  process.env.FAKE_NPM_MODE = 'slow';
  process.env.FAKE_NPM_SLEEP_MS = '2500';
  fs.rmSync(sb.startedFile, { force: true });

  let settled = false;
  const pending = installMod.installStaged(NEW_VERSION);
  pending.then(() => { settled = true; }, () => { settled = true; });

  await waitFor(() => fs.existsSync(sb.startedFile), {
    timeoutMs: 8000,
    label: '假 npm 在 slow 模式下写出 stage 树并落 started 信号',
  });

  const liveDuring = treeSnapshot(sb.live);
  check('installStaged 运行中（假 npm 已写 stage 树）现网树哈希未变', sameSnapshot(liveBefore, liveDuring), snapshotDiff(liveBefore, liveDuring));
  check('installStaged 运行中现网 bin/dsh 软链未变', fs.readlinkSync(path.join(sb.prefix, 'bin', 'dsh')) === binLinkBefore);
  check('installStaged 运行中假 npm 尚未结束（确认是安装进行中取样）', settled === false);

  const stageNamesDuring = stageDirs(sb.prefix);
  check('installStaged 在临时 prefix 下使用 .dsh-restart-stage-* 隔离目录', stageNamesDuring.length === 1, `实际：${JSON.stringify(stageNamesDuring)}`);
  const stagePkgDuring = packDir(path.join(sb.prefix, stageNamesDuring[0] || 'missing'));
  check('stage 目录内已写入新版完整包树', readText(path.join(stagePkgDuring, 'package.json')).includes(NEW_VERSION)
    && fs.existsSync(path.join(stagePkgDuring, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json')));

  const result = await pending;
  check('installStaged 返回 ok:true', result && result.ok === true, JSON.stringify({ ok: result && result.ok, code: result && result.code, timedOut: result && result.timedOut }));

  const calls = readNpmLog(sb);
  const call = calls[0] || '';
  check('假 npm 被调用一次且参数含目标版本', calls.length === 1 && call.includes(`@deepseek-ai/dsh@${NEW_VERSION}`), `calls=${JSON.stringify(calls)}`);
  const stageRoot = stageNamesDuring.length > 0 ? path.join(sb.prefix, stageNamesDuring[0]) : '';
  check('假 npm 的 --prefix 指向隔离 stage 目录（不是现网前缀）',
    stageRoot !== '' && call.includes(`--prefix ${stageRoot}`) && path.resolve(stageRoot) !== path.resolve(sb.prefix),
    `call=${call}`);

  const liveAfter = treeSnapshot(sb.live);
  check('installStaged 返回后现网树仍与开始前完全一致', sameSnapshot(liveBefore, liveAfter), snapshotDiff(liveBefore, liveAfter));
  const stageNamesAfter = stageDirs(sb.prefix);
  check('installStaged 成功时保留 stage 树供校验/交换（不原地替换 live）',
    stageNamesAfter.length === 1 && readText(path.join(packDir(path.join(sb.prefix, stageNamesAfter[0])), 'package.json')).includes(NEW_VERSION),
    JSON.stringify(stageNamesAfter));
}

/** 2) 安装超时 → 现网完好、stage 清理、phase failed 且错误提到超时。 */
async function case2Timeout(sb, check) {
  await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.DSH_RESTART_INSTALL_TIMEOUT_MS = '500';
  process.env.FAKE_NPM_MODE = 'hang';
  process.env.FAKE_NPM_HANG_SECONDS = '10';

  const liveBefore = treeSnapshot(sb.live);
  let restarts = 0;
  const started = upgrade.startUpgrade({ to: NEW_VERSION, restart: () => { restarts += 1; } });
  check('startUpgrade 启动成功', started && started.ok === true, JSON.stringify(started));

  await waitFor(() => upgrade.status().phase === 'failed', { timeoutMs: 8000, label: '超时后 phase 进入 failed' });
  const status = upgrade.status();

  check('超时后现网树哈希未变', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));
  check('超时后旧版仍能 --version 输出旧版本', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  check('超时后 stage 目录已被清理', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));
  check('超时后 phase 为 failed', status.phase === 'failed', `phase=${status.phase}`);
  check('超时错误提到「超时」', /超时|timeout/i.test(status.error || ''), `error=${status.error}`);
  check('超时后 pending 不存在', !fs.existsSync(sb.pendingFile) && status.pending === null, JSON.stringify(status.pending));
  check('超时后未触发 restart', restarts === 0, `restarts=${restarts}`);
  check('超时后 isBusy() 为 false', upgrade.isBusy() === false);
}

/** 3) npm 失败（非超时）→ 现网完好、stage 清理、无 pending、错误“npm 安装失败”。 */
async function case3NpmFail(sb, check) {
  await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'fail';

  const liveBefore = treeSnapshot(sb.live);
  let restarts = 0;
  const started = upgrade.startUpgrade({ to: NEW_VERSION, restart: () => { restarts += 1; } });
  check('startUpgrade 启动成功', started && started.ok === true, JSON.stringify(started));

  await waitFor(() => upgrade.status().phase === 'failed', { timeoutMs: 8000, label: '安装失败后 phase 进入 failed' });
  const status = upgrade.status();

  check('npm 失败后现网树哈希未变', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));
  check('npm 失败后旧版仍能 --version 输出旧版本', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  check('npm 失败后 stage 目录（含半截树）已被清理', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));
  check('npm 失败后 pending 不存在', !fs.existsSync(sb.pendingFile) && status.pending === null, JSON.stringify(status.pending));
  check('错误为「npm 安装失败」', (status.error || '').includes('npm 安装失败'), `error=${status.error}`);
  check('phase 为 failed', status.phase === 'failed', `phase=${status.phase}`);
  check('npm 失败后未触发 restart', restarts === 0, `restarts=${restarts}`);
  check('假 npm 确实收到了安装调用', readNpmLog(sb).some((line) => line.includes(`@deepseek-ai/dsh@${NEW_VERSION}`)), JSON.stringify(readNpmLog(sb)));
}

/** 4) 完整成功升级：live 新版、完整旧树备份、pending 在 restart 时存在、reconcile 后 done。 */
async function case4SuccessFlow(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  let restarts = 0;
  let phaseAtRestart = null;
  let pendingAtRestart = null;
  const started = upgrade.startUpgrade({
    to: NEW_VERSION,
    restart: () => {
      restarts += 1;
      phaseAtRestart = upgrade.status().phase;
      try {
        pendingAtRestart = readJson(sb.pendingFile);
      } catch {
        pendingAtRestart = null;
      }
    },
  });
  check('startUpgrade 启动成功', started && started.ok === true, JSON.stringify(started));

  await waitFor(() => restarts > 0, { timeoutMs: 10000, label: '升级成功路径调用注入的 restart' });
  check('restart 注入被调用一次（未真的重启）', restarts === 1, `restarts=${restarts}`);
  check('restart 时 phase 为 restarting', phaseAtRestart === 'restarting', `phaseAtRestart=${phaseAtRestart}`);
  check('restart 时 pending 已写入：from=旧版，to=新版',
    pendingAtRestart !== null && pendingAtRestart.from === OLD_VERSION && pendingAtRestart.to === NEW_VERSION,
    JSON.stringify(pendingAtRestart));
  check('restart 返回后 pending 文件仍存在（等待新宿主 reconcile）', fs.existsSync(sb.pendingFile));

  // live 变为新版完整树
  const livePkg = readJson(path.join(sb.live, 'package.json'));
  check('live package.json 版本为新版', livePkg.version === NEW_VERSION, `version=${livePkg.version}`);
  check('live --version 输出新版', runVersion(sb.live) === NEW_VERSION, runVersion(sb.live));
  check('live 含新版 node_modules（dsh-app-boot）',
    fs.existsSync(path.join(sb.live, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json')));
  check('live 带假 npm 新版标记', readText(path.join(sb.live, 'lib', 'fake-npm-marker.txt')).trim() === NEW_VERSION);
  check('live 不再含旧版专属文件/旧依赖（不是混合树）',
    !fs.existsSync(path.join(sb.live, 'lib', 'legacy-marker.txt'))
    && !fs.existsSync(path.join(sb.live, 'node_modules', 'some-old-dep')));

  // backupDir/dsh 完整旧树（含 node_modules）
  const backupDir = pendingAtRestart ? pendingAtRestart.backupDir : '';
  const backupTree = backupDir === '' ? '' : path.join(backupDir, 'dsh');
  check('backup 目录名形如 dsh-<旧版>-<stamp>',
    backupDir !== '' && path.basename(backupDir).startsWith(`dsh-${OLD_VERSION}-`),
    `backupDir=${backupDir}`);
  let backupPkg = null;
  try { backupPkg = readJson(path.join(backupTree, 'package.json')); } catch { /* 缺失 */ }
  check('backupDir/dsh 是旧版完整树：package.json 为旧版', backupPkg !== null && backupPkg.version === OLD_VERSION, JSON.stringify(backupPkg));
  let backupBootPkg = null;
  try { backupBootPkg = readJson(path.join(backupTree, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json')); } catch { /* 缺失 */ }
  check('backupDir/dsh 含完整 node_modules（dsh-app-boot 为旧版）',
    backupBootPkg !== null && backupBootPkg.version === OLD_VERSION && backupBootPkg.tree === 'old',
    JSON.stringify(backupBootPkg));
  check('backupDir/dsh 保留旧版 node_modules 旧依赖 some-old-dep',
    fs.existsSync(path.join(backupTree, 'node_modules', 'some-old-dep', 'package.json')));
  check('backupDir/dsh 保留旧版专属文件与旧 bin 哈希',
    fs.existsSync(path.join(backupTree, 'lib', 'legacy-marker.txt'))
    && hashFile(path.join(backupTree, 'lib', 'bin.js')) === sb.oldBinHash);
  check('backupDir/dsh 不含新版的假 npm 标记（旧树原样完整搬入）',
    !fs.existsSync(path.join(backupTree, 'lib', 'fake-npm-marker.txt')));
  check('交换后 stage 目录已清理', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));
  check('现网 bin/dsh 仍指向现网入口',
    fs.readlinkSync(path.join(sb.prefix, 'bin', 'dsh')) === '../lib/node_modules/@deepseek-ai/dsh/lib/bin.js');

  // rollbackTargets 边界
  const targets = upgrade.rollbackTargets();
  check('rollbackTargets 列出旧版完整备份',
    targets.some((item) => item.version === OLD_VERSION && item.source === 'backup'
      && path.resolve(item.backupDir) === path.resolve(backupDir)),
    JSON.stringify(targets));
  check('rollbackTargets 不把当前新版列为回滚目标', !targets.some((item) => item.version === NEW_VERSION), JSON.stringify(targets));

  const emptyBackup = path.join(sb.backupRoot, 'dsh-0.2.0-2026-01-01T00-00-00-000Z');
  fs.mkdirSync(emptyBackup, { recursive: true });
  check('rollbackTargets 跳过没有 dsh/ 目录的备份目录', !upgrade.rollbackTargets().some((item) => item.version === '0.2.0'));

  const codeOnlyBackup = path.join(sb.backupRoot, `dsh-${OLD_VERSION}-2099-01-01T00-00-00-000Z`);
  fs.mkdirSync(path.join(codeOnlyBackup, 'dsh', 'lib'), { recursive: true });
  writeJson(path.join(codeOnlyBackup, 'dsh', 'package.json'), { name: '@deepseek-ai/dsh', version: OLD_VERSION });
  const future = new Date(Date.now() + 3600 * 1000);
  fs.utimesSync(codeOnlyBackup, future, future);
  const picked = upgrade.rollbackTargets().find((item) => item.version === OLD_VERSION);
  check('同一版本有多份备份时优先完整树备份（而非更新的纯代码备份）',
    picked !== undefined && path.resolve(picked.backupDir) === path.resolve(backupDir),
    picked ? picked.backupDir : 'undefined');

  // 新宿主启动后 reconcile
  const reconciled = upgrade.reconcileAfterBoot();
  check('reconcileAfterBoot 判定升级已验证', reconciled !== null && reconciled.verified === true && reconciled.version === NEW_VERSION, JSON.stringify(reconciled));
  check('reconcileAfterBoot 清除 pending 文件', !fs.existsSync(sb.pendingFile));
  const after = upgrade.status();
  check('reconcileAfterBoot 后 phase 为 done', after.phase === 'done', `phase=${after.phase}`);
  check('reconcileAfterBoot 后 pending 为 null', after.pending === null, JSON.stringify(after.pending));
  let last = null;
  try { last = readJson(sb.lastFile); } catch { /* 缺失 */ }
  check('upgrade-last.json 记录 phase=done、from=旧版、to=新版',
    last !== null && last.phase === 'done' && last.from === OLD_VERSION && last.to === NEW_VERSION,
    JSON.stringify(last));
  const logText = readText(sb.logFile);
  check('upgrade.log 记录「已验证」', logText.includes('已验证'), logText.slice(-300));
  check('installMod.isFullBackup(backupDir) 为 true', installMod.isFullBackup(backupDir) === true);
}

/** 5) 成功升级后离线回滚（假 npm 永远失败）：完整备份恢复旧版且不调用 npm。 */
async function case5OfflineRollbackExplicit(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  let restarts = 0;
  const started = upgrade.startUpgrade({ to: NEW_VERSION, restart: () => { restarts += 1; } });
  check('升级启动成功', started && started.ok === true, JSON.stringify(started));
  await waitFor(() => restarts > 0, { timeoutMs: 10000, label: '升级成功调用 restart' });
  const reconciled = upgrade.reconcileAfterBoot();
  check('模拟新宿主启动：reconcileAfterBoot 已验证', reconciled !== null && reconciled.verified === true, JSON.stringify(reconciled));

  // 令假 npm 永远失败：离线回滚若依赖 npm 必然失败并留下调用记录。
  process.env.FAKE_NPM_MODE = 'fail';
  const callsBefore = npmCallCount(sb);
  const result = await upgrade.rollbackTo(OLD_VERSION);
  const callsAfter = npmCallCount(sb);

  check('离线 rollbackTo(旧版) 返回 ok:true', result && result.ok === true, JSON.stringify(result));
  let livePkg = null;
  try { livePkg = readJson(path.join(sb.live, 'package.json')); } catch { /* 缺失 */ }
  check('回滚后 live package.json 回到旧版', livePkg !== null && livePkg.version === OLD_VERSION, JSON.stringify(livePkg));
  check('回滚后 live node_modules 完整（dsh-app-boot 旧版 + some-old-dep）',
    readText(path.join(sb.live, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json')).includes(OLD_VERSION)
    && fs.existsSync(path.join(sb.live, 'node_modules', 'some-old-dep', 'package.json')));
  check('回滚后 live 与升级前完整树哈希完全一致', sameSnapshot(sb.oldSnapshot, treeSnapshot(sb.live)), snapshotDiff(sb.oldSnapshot, treeSnapshot(sb.live)));
  check('回滚后旧版 --version 输出旧版本', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  const l1 = await installMod.verifyL1(OLD_VERSION);
  check('回滚后 verifyL1(旧版) 通过', l1 && l1.ok === true, JSON.stringify(l1));
  check('离线回滚全程未调用 npm', callsAfter === callsBefore, `npm 调用数 ${callsBefore} → ${callsAfter}`);
  check('回滚后 pending 已清除', !fs.existsSync(sb.pendingFile) && upgrade.status().pending === null);
  check('回滚后 phase 为 rolled-back', upgrade.status().phase === 'rolled-back', `phase=${upgrade.status().phase}`);
  check('回滚后 isBusy() 为 false', upgrade.isBusy() === false);
}

/** 5b) 不传版本的 rollbackTo()（按升级记录回滚）同样离线恢复。 */
async function case5bOfflineRollbackDefault(sb, check) {
  await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  let restarts = 0;
  const started = upgrade.startUpgrade({ to: NEW_VERSION, restart: () => { restarts += 1; } });
  check('升级启动成功', started && started.ok === true, JSON.stringify(started));
  await waitFor(() => restarts > 0, { timeoutMs: 10000, label: '升级成功调用 restart' });
  const reconciled = upgrade.reconcileAfterBoot();
  check('模拟新宿主启动：reconcileAfterBoot 已验证', reconciled !== null && reconciled.verified === true, JSON.stringify(reconciled));

  process.env.FAKE_NPM_MODE = 'fail';
  const callsBefore = npmCallCount(sb);
  const result = await upgrade.rollbackTo();
  check('rollbackTo() 无参离线回滚成功', result && result.ok === true, JSON.stringify(result));
  check('无参回滚后 live 与升级前完整树完全一致', sameSnapshot(sb.oldSnapshot, treeSnapshot(sb.live)), snapshotDiff(sb.oldSnapshot, treeSnapshot(sb.live)));
  check('无参回滚后旧版 --version 输出旧版本', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  check('无参回滚未调用 npm', npmCallCount(sb) === callsBefore, `${callsBefore} → ${npmCallCount(sb)}`);
  check('无参回滚后 phase 为 rolled-back', upgrade.status().phase === 'rolled-back', `phase=${upgrade.status().phase}`);
}

/** 6) verifyL1(stage) 目标版本不符 → 现网不变、stage 清理、无 pending、不重启。 */
async function case6VerifyStageMismatch(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'wrong-version';
  process.env.FAKE_NPM_WRONG_VERSION = '0.3.9';

  const liveBefore = treeSnapshot(sb.live);
  let restarts = 0;
  const started = upgrade.startUpgrade({ to: NEW_VERSION, restart: () => { restarts += 1; } });
  check('startUpgrade 启动成功', started && started.ok === true, JSON.stringify(started));

  await waitFor(() => upgrade.status().phase === 'failed', { timeoutMs: 10000, label: 'L1 版本不符后 phase 进入 failed' });
  const status = upgrade.status();

  check('L1 失败后现网树哈希未变', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));
  check('L1 失败后现网 package.json 仍为旧版', readJson(path.join(sb.live, 'package.json')).version === OLD_VERSION);
  check('L1 失败后现网旧版 --version 正常', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  check('L1 失败后 stage 目录已清理', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));
  check('L1 失败后 pending 未写入', !fs.existsSync(sb.pendingFile) && status.pending === null, JSON.stringify(status.pending));
  check('L1 失败后未触发 restart', restarts === 0, `restarts=${restarts}`);
  check('phase 为 failed', status.phase === 'failed', `phase=${status.phase}`);
  check('错误包含期望/实际版本信息', (status.error || '').includes(NEW_VERSION) && (status.error || '').includes('0.3.9'), `error=${status.error}`);

  const liveMismatch = await installMod.verifyL1(NEW_VERSION);
  check('verifyL1(期望新版) 对旧现网返回 ok:false', liveMismatch && liveMismatch.ok === false, JSON.stringify(liveMismatch));
  const liveMatch = await installMod.verifyL1(OLD_VERSION);
  check('verifyL1(期望旧版) 对旧现网返回 ok:true', liveMatch && liveMatch.ok === true, JSON.stringify(liveMatch));
}

/** 7a) 升级进行中（phase=install）POST /restart 返回 409，且不触发重启。 */
async function case7aRestartBlockedDuringInstall(sb, check) {
  await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  const { routes } = await setupRoutes(sb);
  process.env.FAKE_NPM_MODE = 'hang';
  process.env.FAKE_NPM_HANG_SECONDS = '6';
  process.env.DSH_RESTART_INSTALL_TIMEOUT_MS = '2500';

  const liveBefore = treeSnapshot(sb.live);
  const startResponse = await callRoute(routes, ROUTE_UPGRADE_START, {
    body: JSON.stringify({ to: NEW_VERSION }),
  });
  check('POST /upgrade/start 返回 202', startResponse.status === 202, `${startResponse.status} ${startResponse.body.slice(0, 200)}`);
  check('/upgrade/start 响应 ok:true', startResponse.json !== null && startResponse.json.ok === true, startResponse.body.slice(0, 200));

  await waitFor(() => {
    const status = upgrade.status();
    return status.phase === 'install' && fs.existsSync(sb.startedFile);
  }, { timeoutMs: 5000, label: '升级进入 install 且假 npm 已开始写 stage' });
  check('升级 install 进行中 status().busy 为 true', upgrade.status().busy === true, `busy=${upgrade.status().busy}`);

  const restartResponse = await callRoute(routes, ROUTE_RESTART, { body: '' });
  check('升级 install 期间 POST /restart 返回 409', restartResponse.status === 409, `${restartResponse.status} ${restartResponse.body}`);
  check('409 响应 JSON ok:false 且 error 提示升级/回滚进行中',
    restartResponse.json !== null
    && restartResponse.json.ok === false
    && typeof restartResponse.json.error === 'string'
    && /升级|回滚/.test(restartResponse.json.error)
    && /进行中|等待/.test(restartResponse.json.error),
    restartResponse.body);
  check('409 响应 content-type 为 JSON',
    String(restartResponse.headers['content-type'] || '').includes('application/json'),
    JSON.stringify(restartResponse.headers));

  // 让超时收尾，确认整个过程中没有走到真实 restart，现网也没被动过。
  await waitFor(() => upgrade.status().phase === 'failed', { timeoutMs: 8000, label: '安装超时后收尾 failed' });
  check('install 期间被 409 拦截后最终 phase=failed（未触发重启）', upgrade.status().phase === 'failed', upgrade.status().phase);
  check('install 期间现网树未被改动', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));
}

/** 7b) 回滚进行中（phase=rolling-back，慢速暂存 npm 回滚路径）POST /restart 返回 409。 */
async function case7bRestartBlockedDuringRollback(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  let restarts = 0;
  const started = upgrade.startUpgrade({ to: NEW_VERSION, restart: () => { restarts += 1; } });
  check('升级启动成功', started && started.ok === true, JSON.stringify(started));
  await waitFor(() => restarts > 0, { timeoutMs: 10000, label: '升级成功调用 restart' });
  const reconciled = upgrade.reconcileAfterBoot();
  check('模拟新宿主启动：reconcileAfterBoot 已验证', reconciled !== null && reconciled.verified === true, JSON.stringify(reconciled));

  let last = null;
  try { last = readJson(sb.lastFile); } catch { /* 缺失 */ }
  const backupDir = last ? last.backupDir : '';
  check('升级记录保留 backupDir 指向完整旧树', backupDir !== '' && fs.existsSync(path.join(backupDir, 'dsh', 'node_modules')));
  if (backupDir === '') return;

  // 降级成旧式纯代码备份 → rollback() 走「从 npm 暂存安装旧版」路径，可用慢速假 npm 拉长 rolling-back。
  fs.rmSync(path.join(backupDir, 'dsh', 'node_modules'), { recursive: true, force: true });
  check('移除备份 node_modules 后 isFullBackup 为 false', installMod.isFullBackup(backupDir) === false);

  const { routes } = await setupRoutes(sb);
  process.env.FAKE_NPM_MODE = 'slow';
  process.env.FAKE_NPM_SLEEP_MS = '2500';
  fs.rmSync(sb.startedFile, { force: true });

  const rollbackPromise = upgrade.rollbackTo();
  await waitFor(() => upgrade.status().phase === 'rolling-back', { timeoutMs: 4000, label: '回滚进入 rolling-back' });
  await waitFor(() => fs.existsSync(sb.startedFile), { timeoutMs: 4000, label: '回滚路径的假 npm 已开始慢速安装' });
  check('回滚进行中 phase 为 rolling-back', upgrade.status().phase === 'rolling-back', `phase=${upgrade.status().phase}`);
  check('rolling-back 期间 isBusy() 为 true', upgrade.isBusy() === true);

  const restartResponse = await callRoute(routes, ROUTE_RESTART, { body: '' });
  check('rolling-back 期间 POST /restart 返回 409', restartResponse.status === 409, `${restartResponse.status} ${restartResponse.body}`);
  check('rolling-back 的 409 JSON ok:false 且 error 提示进行中',
    restartResponse.json !== null
    && restartResponse.json.ok === false
    && typeof restartResponse.json.error === 'string'
    && /升级|回滚/.test(restartResponse.json.error)
    && /进行中|等待/.test(restartResponse.json.error),
    restartResponse.body);
  check('rolling-back 取样时假 npm 仍在慢速安装（确在回滚中）',
    fs.existsSync(sb.startedFile) && upgrade.status().phase === 'rolling-back',
    `phase=${upgrade.status().phase}`);

  const result = await rollbackPromise;
  check('慢速暂存回滚最终完成 ok:true', result && result.ok === true, JSON.stringify(result));
  check('回滚完成后 live 为旧版', readJson(path.join(sb.live, 'package.json')).version === OLD_VERSION
    && runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  check('回滚完成后 phase=rolled-back 且 isBusy()=false',
    upgrade.status().phase === 'rolled-back' && upgrade.isBusy() === false,
    `phase=${upgrade.status().phase} busy=${upgrade.isBusy()}`);
  check('回滚完成后无遗留 stage 目录', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));
}

/** 8) rollbackTo 对「已发布版本」的支持：GitHub Releases 列表里的版本可暂存安装回滚，乱填版本拒绝且不调 npm。 */
async function case8PublishedVersionRollback(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const upgrade = await importUpgrade();

  // 用 stub 替换 GitHub Releases 查询：列表只含 0.3.0-rc.2（本地没有任何备份）。
  const fetchCalls = [];
  const published = [{ tag_name: 'dsh-v0.3.0-rc.2', draft: false, published_at: '2026-12-10T00:00:00Z' }];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url: String(url), method: options && options.method ? options.method : 'GET' });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => published,
    };
  };

  process.env.FAKE_NPM_MODE = 'ok';
  const liveBefore = treeSnapshot(sb.live);

  // (b) 乱填版本：不在本地备份，也不在已发布列表 → 拒绝，不调用 npm。
  const bogus = await upgrade.rollbackTo('0.2.0');
  check('乱填版本 rollbackTo 返回 ok:false', bogus && bogus.ok === false, JSON.stringify(bogus));
  check('乱填版本拒绝原因说明本地无备份且不在已发布版本',
    typeof (bogus && bogus.detail) === 'string' && bogus.detail.includes('0.2.0') && /已发布/.test(bogus.detail),
    bogus && bogus.detail);
  check('乱填版本被拒绝后未调用 npm', npmCallCount(sb) === 0, `npm 调用数=${npmCallCount(sb)}`);
  check('乱填版本被拒绝后现网树未变', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));
  check('乱填版本被拒绝后 isBusy() 为 false', upgrade.isBusy() === false);
  check('已发布版本查询走了 GitHub Releases 接口',
    fetchCalls.length === 1 && fetchCalls[0].url.includes('api.github.com/repos/deepseek-ai/deepseek-harness/releases'),
    JSON.stringify(fetchCalls));

  // (a) 已发布版本 0.3.0-rc.2：本地没有备份，但出现在 publishedVersions() → 允许暂存安装回滚。
  const result = await upgrade.rollbackTo('0.3.0-rc.2');
  check('已发布版本 rollbackTo 返回 ok:true', result && result.ok === true, JSON.stringify(result));
  check('已发布版本回滚后 live package.json 为目标版本',
    readJson(path.join(sb.live, 'package.json')).version === '0.3.0-rc.2',
    readJson(path.join(sb.live, 'package.json')).version);
  check('已发布版本回滚后 live --version 输出目标版本', runVersion(sb.live) === '0.3.0-rc.2', runVersion(sb.live));
  const l1 = await installMod.verifyL1('0.3.0-rc.2');
  check('已发布版本回滚后 verifyL1(目标版本) 通过', l1 && l1.ok === true, JSON.stringify(l1));
  const calls = readNpmLog(sb);
  check('已发布版本回滚通过假 npm 暂存安装目标版本（参数含版本与隔离 stage 前缀）',
    calls.length === 1
    && calls[0].includes('@deepseek-ai/dsh@0.3.0-rc.2')
    && /--prefix \S*\.dsh-restart-stage-/.test(calls[0]),
    JSON.stringify(calls));
  check('已发布版本回滚查询了 GitHub Releases', fetchCalls.length === 2, `fetch 次数=${fetchCalls.length}`);
  check('已发布版本回滚后旧版完整树已备份（可再回滚）',
    upgrade.rollbackTargets().some((item) => item.version === OLD_VERSION && item.source === 'backup'
      && fs.existsSync(path.join(item.backupDir, 'dsh', 'node_modules'))),
    JSON.stringify(upgrade.rollbackTargets()));
  check('已发布版本回滚后 phase 为 rolled-back 且 isBusy() 为 false',
    upgrade.status().phase === 'rolled-back' && upgrade.isBusy() === false,
    `phase=${upgrade.status().phase} busy=${upgrade.isBusy()}`);
  check('已发布版本回滚后无遗留 stage 目录', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));

  // F9：回滚到旧版 rc.2 后，刚才完整备份下来的 rc.3（版本号 > 当前 rc.2）仍应能经本地备份
  // 恢复回去 —— 本地 full 备份不受「target 必须低于 current」限制，且不依赖 npm。
  const npmCallsBeforeRestore = npmCallCount(sb);
  const fetchCallsBeforeRestore = fetchCalls.length;
  const restore = await upgrade.rollbackTo(OLD_VERSION);
  check('本地完整备份允许向上恢复：rc.2 → rc.3 rollbackTo 返回 ok:true', restore && restore.ok === true, JSON.stringify(restore));
  check('向上恢复后 live package.json 回到 rc.3',
    readJson(path.join(sb.live, 'package.json')).version === OLD_VERSION,
    readJson(path.join(sb.live, 'package.json')).version);
  check('向上恢复后 live --version 输出 rc.3', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  const l1Restored = await installMod.verifyL1(OLD_VERSION);
  check('向上恢复后 verifyL1(rc.3) 通过', l1Restored && l1Restored.ok === true, JSON.stringify(l1Restored));
  check('向上恢复后 live 与升级前原始完整树哈希一致', sameSnapshot(sb.oldSnapshot, treeSnapshot(sb.live)), snapshotDiff(sb.oldSnapshot, treeSnapshot(sb.live)));
  check('向上恢复使用本地完整备份：未再调用 npm、也未再查询 GitHub Releases',
    npmCallCount(sb) === npmCallsBeforeRestore
    && npmCallCount(sb) === 1
    && fetchCalls.length === fetchCallsBeforeRestore,
    `npm=${npmCallCount(sb)} fetch=${fetchCalls.length}`);
  check('向上恢复后 phase 为 rolled-back 且 isBusy() 为 false',
    upgrade.status().phase === 'rolled-back' && upgrade.isBusy() === false,
    `phase=${upgrade.status().phase} busy=${upgrade.isBusy()}`);
}

/** 9) 并发双 rollbackTo（显式已发布版本）：同步锁保证只有一个成功，另一个立即拒绝。 */
async function case9ConcurrentRollbackTo(sb, check) {
  const { installMod } = await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  const liveBefore = treeSnapshot(sb.live);
  const fetchCalls = [];
  let fetchSettled = false;
  const published = [{ tag_name: 'dsh-v0.3.0-rc.2', draft: false, published_at: '2026-12-10T00:00:00Z' }];
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    await sleep(200);
    fetchSettled = true;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => published,
    };
  };

  // 两次调用必须背靠背同步发起，才能覆盖「第一次还在 await publishedVersions()」的窗口。
  const firstPromise = upgrade.rollbackTo('0.3.0-rc.2');
  const secondPromise = upgrade.rollbackTo('0.3.0-rc.2');

  check('并发调用发起后 GitHub 查询仍在等待中', fetchCalls.length === 1 && fetchSettled === false, `fetchCalls=${fetchCalls.length} settled=${fetchSettled}`);
  check('查询期间 status().busy 为 true', upgrade.status().busy === true, `busy=${upgrade.status().busy}`);
  check('查询期间 isBusy() 为 true', upgrade.isBusy() === true);
  await sleep(30);
  check('延迟窗口内仍 busy 且未调用 npm（第二次未穿越锁）',
    upgrade.status().busy === true && fetchSettled === false && npmCallCount(sb) === 0,
    `busy=${upgrade.status().busy} settled=${fetchSettled} npm=${npmCallCount(sb)}`);
  check('查询期间现网树未被改动', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));

  const results = await Promise.all([firstPromise, secondPromise]);
  const okResults = results.filter((item) => item && item.ok === true);
  const failedResults = results.filter((item) => item && item.ok === false);
  check('并发两次 rollbackTo 只有一个返回 ok:true', okResults.length === 1, JSON.stringify(results));
  check('另一个返回 ok:false 且提示升级/回滚进行中或已有操作',
    failedResults.length === 1
    && typeof failedResults[0].detail === 'string'
    && /升级或回滚正在进行|进行中|已有操作/.test(failedResults[0].detail),
    JSON.stringify(results));

  check('假 npm 只被调用 1 次', npmCallCount(sb) === 1, `npm 调用数=${npmCallCount(sb)}；日志=${JSON.stringify(readNpmLog(sb))}`);
  check('假 npm 收到的是目标版本安装请求',
    readNpmLog(sb).some((line) => line.includes('@deepseek-ai/dsh@0.3.0-rc.2') && /--prefix \S*\.dsh-restart-stage-/.test(line)),
    JSON.stringify(readNpmLog(sb)));
  check('GitHub Releases 只被查询 1 次（第二次在锁处被拒）', fetchCalls.length === 1, `fetchCalls=${fetchCalls.length}`);

  check('最终 live package.json 为目标版本 rc.2',
    readJson(path.join(sb.live, 'package.json')).version === '0.3.0-rc.2',
    readJson(path.join(sb.live, 'package.json')).version);
  check('最终 live --version 输出目标版本', runVersion(sb.live) === '0.3.0-rc.2', runVersion(sb.live));
  const l1 = await installMod.verifyL1('0.3.0-rc.2');
  check('最终 verifyL1(目标版本) 通过', l1 && l1.ok === true, JSON.stringify(l1));
  const backupNames = fs.existsSync(sb.backupRoot)
    ? fs.readdirSync(sb.backupRoot).filter((name) => name.startsWith('dsh-')).sort()
    : [];
  check('没有发生并发双回滚/双备份：备份目录数量为 1（旧版 rc.3 完整树）',
    backupNames.length === 1
    && backupNames[0].startsWith(`dsh-${OLD_VERSION}-`)
    && fs.existsSync(path.join(sb.backupRoot, backupNames[0], 'dsh', 'node_modules')),
    JSON.stringify(backupNames));
  check('无遗留 stage 目录', stageDirs(sb.prefix).length === 0, JSON.stringify(stageDirs(sb.prefix)));
  check('结束后 phase=rolled-back 且 isBusy()=false',
    upgrade.status().phase === 'rolled-back' && upgrade.isBusy() === false,
    `phase=${upgrade.status().phase} busy=${upgrade.isBusy()}`);
}

/** 9b) 发布列表查询失败 / 目标非法被拒后，rollbackInFlight 锁已释放（isBusy 恢复 false）。 */
async function case9bRollbackLockReleasedOnError(sb, check) {
  await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  const liveBefore = treeSnapshot(sb.live);
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({}) };
  };

  const failed = await upgrade.rollbackTo('0.3.0-rc.2');
  check('发布列表查询失败时 rollbackTo 返回 ok:false', failed && failed.ok === false, JSON.stringify(failed));
  check('查询失败错误说明查询已发布版本失败', typeof (failed && failed.detail) === 'string' && failed.detail.includes('查询已发布版本失败'), failed && failed.detail);
  check('查询失败后 isBusy() 恢复 false（锁已释放）', upgrade.isBusy() === false && upgrade.status().busy === false);
  check('查询失败后未调用 npm', npmCallCount(sb) === 0, `npm=${npmCallCount(sb)}`);

  const published = [{ tag_name: 'dsh-v0.3.0-rc.2', draft: false, published_at: '2026-12-10T00:00:00Z' }];
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 200, statusText: 'OK', json: async () => published };
  };
  const bogus = await upgrade.rollbackTo('0.2.0');
  check('非法目标（不在本地也不在发布列表）返回 ok:false', bogus && bogus.ok === false, JSON.stringify(bogus));
  check('非法目标被拒后 isBusy() 为 false（锁已释放）', upgrade.isBusy() === false && upgrade.status().busy === false);
  check('非法目标被拒后未调用 npm 且现网未变',
    npmCallCount(sb) === 0 && sameSnapshot(liveBefore, treeSnapshot(sb.live)),
    `npm=${npmCallCount(sb)}`);
  check('两次失败都经过发布列表查询（锁释放后第二次能重新进入）', fetchCalls === 2, `fetchCalls=${fetchCalls}`);
}

/** 10) 本地无备份且 target>current：即使已发布列表含更高版本也应拒绝（升级不走回滚）。 */
async function case10PublishedHigherRejected(sb, check) {
  await requireNewSeams(sb);
  const upgrade = await importUpgrade();
  process.env.FAKE_NPM_MODE = 'ok';

  const liveBefore = treeSnapshot(sb.live);
  let fetchCalls = 0;
  const published = [{ tag_name: 'dsh-v0.3.0-rc.4', draft: false, published_at: '2026-12-17T00:00:00Z' }];
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => published,
    };
  };

  const result = await upgrade.rollbackTo(NEW_VERSION);
  check('已发布列表含更高版本 rc.4 但本地无备份、target>current → rollbackTo 拒绝 ok:false',
    result && result.ok === false, JSON.stringify(result));
  check('拒绝原因说明目标高于当前且本地没有备份/应走升级',
    typeof (result && result.detail) === 'string'
    && result.detail.includes(NEW_VERSION)
    && result.detail.includes('高于当前')
    && /本地没有|升级/.test(result.detail),
    result && result.detail);
  check('拒绝后未调用 npm', npmCallCount(sb) === 0, `npm=${npmCallCount(sb)}`);
  check('拒绝后现网树哈希未变', sameSnapshot(liveBefore, treeSnapshot(sb.live)), snapshotDiff(liveBefore, treeSnapshot(sb.live)));
  check('拒绝后 live 仍为 rc.3 且 --version 正常', runVersion(sb.live) === OLD_VERSION, runVersion(sb.live));
  check('拒绝后 isBusy() 恢复 false（锁已释放）', upgrade.isBusy() === false && upgrade.status().busy === false);
  check('拒绝后未进入 rolling-back/rolled-back 阶段',
    !['rolling-back', 'rolled-back'].includes(upgrade.status().phase),
    `phase=${upgrade.status().phase}`);
}

// ── 运行器 ────────────────────────────────────────────────────────────────────

const CASES = [
  ['1-staged-install-live-untouched', 'installStaged 期间现网树不被改动（隔离 stage）', case1StagedInstallUntouched],
  ['2-timeout', '安装超时→现网完好/stage 清理/phase failed/错误提超时', case2Timeout],
  ['3-npm-fail', 'npm 失败→现网完好/无 pending/错误“npm 安装失败”', case3NpmFail],
  ['4-success-flow', '成功升级→新版 live/完整旧树备份/pending→reconcile done', case4SuccessFlow],
  ['5-offline-rollback-explicit', '离线回滚指定版本→完整备份恢复旧版/不依赖 npm', case5OfflineRollbackExplicit],
  ['5b-offline-rollback-default', '离线无参 rollbackTo()→按记录完整备份恢复旧版', case5bOfflineRollbackDefault],
  ['6-verify-stage-mismatch', 'verifyL1(stage) 版本不符→现网不变/stage 清理/无 pending', case6VerifyStageMismatch],
  ['7a-restart-409-install', '升级 install 中 POST /restart 返回 409 且不触发重启', case7aRestartBlockedDuringInstall],
  ['7b-restart-409-rollback', '回滚 rolling-back 中 POST /restart 返回 409', case7bRestartBlockedDuringRollback],
  ['8-published-version-rollback', '已发布版本回滚成功/乱填版本拒绝且不调 npm', case8PublishedVersionRollback],
  ['9-concurrent-rollback-to', '并发双 rollbackTo 同步锁（仅一个成功/单次 npm/单备份）', case9ConcurrentRollbackTo],
  ['9b-rollback-lock-released-on-error', '查询失败/目标非法后 isBusy 恢复 false（锁释放）', case9bRollbackLockReleasedOnError],
  ['10-published-higher-rejected', '本地无备份且 target>current（published 含 rc.4）拒绝且不调 npm', case10PublishedHigherRejected],
];

async function runChildCase(name) {
  const entry = CASES.find((item) => item[0] === name);
  if (entry === undefined) {
    console.log(`FAIL 未知用例 ${name}`);
    process.exitCode = 1;
    return;
  }
  const results = [];
  const check = (label, ok, detail = '') => {
    const passed = Boolean(ok);
    results.push({ label, passed });
    if (passed) {
      console.log(`PASS ${label}`);
    } else {
      console.log(`FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
    }
    return passed;
  };

  let sandbox = null;
  try {
    sandbox = makeSandbox();
    await entry[2](sandbox, check);
  } catch (error) {
    check(`[${name}] 执行未抛异常`, false, error && error.stack ? error.stack : String(error));
  } finally {
    if (sandbox !== null) {
      try { fs.rmSync(sandbox.root, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
    }
  }

  const failed = results.filter((item) => !item.passed).length;
  const passed = results.length - failed;
  console.log(`CASE ${failed === 0 ? 'PASS' : 'FAIL'} ${name} (${passed}/${results.length} checks passed)`);
  process.exitCode = failed === 0 ? 0 : 1;
}

function runAllCases() {
  let failedCases = 0;
  for (const [name, description] of CASES) {
    console.log(`\n=== ${name} — ${description} ===`);
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
      env: { ...process.env },
      encoding: 'utf8',
      timeout: 90000,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) {
      console.log(`FAIL [${name}] 子进程异常：${result.error.message}`);
      failedCases += 1;
      continue;
    }
    if (result.status === 0) {
      console.log(`CASE PASS ${name}`);
    } else {
      failedCases += 1;
      console.log(`CASE FAIL ${name} (exit ${result.status}${result.signal ? `, signal ${result.signal}` : ''})`);
    }
  }
  console.log(`\n汇总：${CASES.length - failedCases}/${CASES.length} 个用例通过${failedCases === 0 ? '' : `，${failedCases} 个失败`}`);
  process.exitCode = failedCases === 0 ? 0 : 1;
}

const caseIndex = process.argv.indexOf('--case');
if (caseIndex === -1) {
  runAllCases();
} else {
  await runChildCase(process.argv[caseIndex + 1]);
}
