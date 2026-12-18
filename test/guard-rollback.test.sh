#!/bin/sh
# dsh-restart-autostart 守护 · 自动回滚回归测试
#
# 跑法：  sh test/guard-rollback.test.sh
# 依赖：  node 在 PATH。被测运行体默认包内 lib/guard/guard.js（可用 DSH_RESTART_GUARD 覆盖）。
#
# 影响面：**全部在临时假 HOME + 假 prefix 里**（$TMPDIR/dsh-rollback-test.$$），
#         不碰真 ~/.dsh、不碰真 ~/.dsh-restart-autostart、不碰真实端口、不联网。
#
# 原理同 guard-classify.test.sh：guard 的 locateDsh() 按
#   dirname(process.execPath)/../lib/node_modules/@deepseek-ai/dsh/lib/bin.js
# 推导 dsh 入口。用一个硬链到真 node 的副本跑 guard，就把现网 pkgDir 引到临时假树。
# 预置失败计数为 MAX_RETRY（3）+ upgrade-pending.json，驱动守卫真实的回滚分支
# （不预置 profile，enterSafeMode 读不到 profile 自然失败，落到回滚主程序）。
#
# 三条断言：
#   1. full-ok    完整树备份（backupDir/dsh/node_modules 存在）→ 离线交换恢复成功：
#                 现网变成旧版，dsh-rolled-back-* 换下后清理（日志留痕），pending 清除；
#   2. full-revert 完整树备份但校验版本不符 → 回退现场，失败保留 pending 有界重试：
#                 第一次 exit 1、attempts=1、现网/备份完好；第二次 exit 0、
#                 attempts=2、不再自动重试、现网/备份仍完好；
#   3. legacy-npm 旧式纯代码备份（无 node_modules）→ cpSync + 假 npm 兜底仍走通，
#                 现网恢复旧版代码、假 npm 被调用补上依赖，pending 清除。
set -u

PORT="${GTEST_PORT:-$((32000 + ($$ % 10000)))}"
GUARD="${DSH_RESTART_GUARD:-$(cd "$(dirname "$0")/.." && pwd)/lib/guard/guard.js}"
ROOT="${TMPDIR:-/tmp}/dsh-rollback-test.$$"
NODE="$ROOT/bin/node"
PKG_DIR="$ROOT/lib/node_modules/@deepseek-ai/dsh"
pass=0
fail=0

case "$PORT" in
  3080 | 3081)
    echo "拒绝在端口 $PORT 上跑测试。用 GTEST_PORT 指定测试端口。"
    exit 2
    ;;
esac

cleanup() {
  rm -rf "$ROOT"
}
trap cleanup EXIT INT TERM

[ -f "$GUARD" ] || { echo "找不到守卫 $GUARD"; exit 2; }

mkdir -p "$ROOT/bin" "$ROOT/fakebin"
if ! ln -f "$(command -v node)" "$NODE" 2>/dev/null; then
  cp "$(command -v node)" "$NODE" || exit 2
fi

# 假 npm：记录参数，把假 prefix 的 dsh 树写成调用参数里指定的版本，并补旧依赖标记。
cat >"$ROOT/fakebin/npm" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >>"$FAKE_NPM_LOG"
version="${3##*@}"
pkg="$FAKE_NPM_PKG_DIR"
mkdir -p "$pkg/lib" "$pkg/node_modules/old-dep"
cat >"$pkg/lib/bin.js" <<JS
console.log('$version');
JS
printf 'old-dep\n' >"$pkg/node_modules/old-dep/marker"
exit 0
SH
chmod +x "$ROOT/fakebin/npm"

# make_tree <目录> <版本> <标记> <是否带 node_modules: 1|0>
make_tree() {
  dir="$1"; ver="$2"; mark="$3"; nm="${4:-1}"
  mkdir -p "$dir/lib"
  printf "console.log('%s');\n" "$ver" >"$dir/lib/bin.js"
  printf '%s\n' "$mark" >"$dir/TREE_MARKER"
  if [ "$nm" = "1" ]; then
    mkdir -p "$dir/node_modules"
    printf '%s\n' "$mark" >"$dir/node_modules/marker"
  fi
}

# write_pending <fake_home> <backup_dir> <prefix>
write_pending() {
  "$NODE" -e '
const fs = require("fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  from: "0.3.0-rc.3",
  to: "0.3.0-rc.4",
  prefix: process.argv[2],
  backupDir: process.argv[3],
  at: new Date().toISOString(),
}, null, 2));
' "$1/.dsh-restart-autostart/upgrade-pending.json" "$3" "$2"
}

# run_guard <fake_home> [额外 env 赋值 ...]，返回退出码
run_guard() {
  fake_home="$1"; shift
  printf '3' >"$fake_home/.dsh-restart-autostart/logs/autostart-$PORT.count"
  env HOME="$fake_home" "$@" "$NODE" "$GUARD" --port "$PORT" >/dev/null 2>&1
  echo $?
}

# ── 场景 1：完整树备份 → 离线交换恢复成功 ──────────────────────────────────
H1="$ROOT/home-full-ok"
S1="$H1/.dsh-restart-autostart"
B1="$S1/backups/dsh-0.3.0-rc.3-full"
mkdir -p "$S1/logs" "$PKG_DIR"
make_tree "$PKG_DIR" "0.3.0-rc.4" "live-new-rc4" 1
make_tree "$B1/dsh" "0.3.0-rc.3" "backup-old-rc3" 1
write_pending "$H1" "$B1" "$ROOT"
code="$(run_guard "$H1")"
LOG1="$S1/logs/autostart-$PORT.log"
rolled="$(ls -d "$B1"/dsh-rolled-back-* 2>/dev/null | head -1)"
problems=""
[ "$code" = "1" ] || problems="$problems exit=$code(期望1)"
[ "$(cat "$PKG_DIR/TREE_MARKER" 2>/dev/null)" = "backup-old-rc3" ] || problems="$problems 现网未变成旧树"
[ "$(cat "$PKG_DIR/node_modules/marker" 2>/dev/null)" = "backup-old-rc3" ] || problems="$problems 现网 node_modules 不是旧备份"
[ "$("$NODE" "$PKG_DIR/lib/bin.js" --version 2>/dev/null)" = "0.3.0-rc.3" ] || problems="$problems 现网 version 非旧版"
[ ! -e "$B1/dsh" ] || problems="$problems backupDir/dsh 仍存在"
[ -z "$rolled" ] || problems="$problems 成功后仍残留 rolled-back：$rolled"
[ ! -e "$S1/upgrade-pending.json" ] || problems="$problems pending 未清除"
grep -qF "dsh-rolled-back-" "$LOG1" 2>/dev/null || problems="$problems 日志缺换下现网目录的 rolled-back 步骤"
grep -qF "已从完整备份恢复" "$LOG1" 2>/dev/null || problems="$problems 日志缺完整备份恢复步骤"
grep -qF "自动回滚成功" "$LOG1" 2>/dev/null || problems="$problems 日志缺回滚成功"
if [ -z "$problems" ]; then
  echo "PASS  full-ok      完整树离线交换恢复成功，现网=旧版，rolled-back 换下后清理，pending 已清"
  pass=$((pass + 1))
else
  echo "FAIL  full-ok     $problems"
  sed 's/^/        /' "$LOG1" 2>/dev/null
  fail=$((fail + 1))
fi

# ── 场景 2：完整树备份但校验失败 → 回退现场 + 有界重试 ──────────────────────
rm -rf "$ROOT/lib"
H2="$ROOT/home-full-bad"
S2="$H2/.dsh-restart-autostart"
B2="$S2/backups/dsh-bad-version"
mkdir -p "$S2/logs" "$PKG_DIR"
make_tree "$PKG_DIR" "0.3.0-rc.4" "live-new-rc4" 1
make_tree "$B2/dsh" "0.3.0-rc.2" "backup-wrong-version" 1
write_pending "$H2" "$B2" "$ROOT"
LOG2="$S2/logs/autostart-$PORT.log"
PENDING2="$S2/upgrade-pending.json"

# 读出 pending 的 rollbackAttempts 与关键字段，证明失败保留且只追加计数。
pending2_state() {
  "$NODE" -e '
const fs = require("fs");
try {
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(String(d.rollbackAttempts) + "|" + d.from + "|" + d.to + "|" + d.backupDir);
} catch {
  process.stdout.write("MISSING");
}
' "$PENDING2" 2>/dev/null
}

# ── 第一次失败：exit 1（交回系统重拉），attempts=1，保留 pending ──
code="$(run_guard "$H2")"
problems=""
[ "$code" = "1" ] || problems="$problems exit=$code(期望1)"
[ "$(cat "$PKG_DIR/TREE_MARKER" 2>/dev/null)" = "live-new-rc4" ] || problems="$problems 现网未保持原样"
[ "$("$NODE" "$PKG_DIR/lib/bin.js" --version 2>/dev/null)" = "0.3.0-rc.4" ] || problems="$problems 现网 version 被改"
[ "$(cat "$B2/dsh/TREE_MARKER" 2>/dev/null)" = "backup-wrong-version" ] || problems="$problems 备份未回位移"
[ "$("$NODE" "$B2/dsh/lib/bin.js" --version 2>/dev/null)" = "0.3.0-rc.2" ] || problems="$problems 备份版本内容被改"
[ -z "$(ls -d "$B2"/dsh-rolled-back-* 2>/dev/null)" ] || problems="$problems 失败后仍残留 rolled-back"
[ -f "$PENDING2" ] || problems="$problems 第一次失败后 pending 未保留"
[ "$(pending2_state)" = "1|0.3.0-rc.3|0.3.0-rc.4|$B2" ] || problems="$problems pending 状态不符：$(pending2_state)"
grep -qF "L1 失败" "$LOG2" 2>/dev/null || problems="$problems 日志缺 L1 失败"
grep -qF "已把恢复的目录移回备份位置" "$LOG2" 2>/dev/null || problems="$problems 日志缺备份回退步骤"
grep -qF "已把被换下的现网目录移回原位" "$LOG2" 2>/dev/null || problems="$problems 日志缺现网回退步骤"
grep -qF "自动回滚未成功" "$LOG2" 2>/dev/null || problems="$problems 日志缺回滚失败结论"
grep -qF "保留 pending，稍后重试" "$LOG2" 2>/dev/null || problems="$problems 日志缺保留 pending 稍后重试"
if [ -z "$problems" ]; then
  echo "PASS  full-revert-1 首次失败：exit 1，现网/备份完好，pending 保留且 rollbackAttempts=1"
  pass=$((pass + 1))
else
  echo "FAIL  full-revert-1 $problems"
  sed 's/^/        /' "$LOG2" 2>/dev/null
  fail=$((fail + 1))
fi

# ── 第二次仍失败：exit 0（停止自动重拉），attempts=2，仍保留 pending ──
: >"$LOG2"
code="$(run_guard "$H2")"
problems=""
[ "$code" = "0" ] || problems="$problems exit=$code(期望0)"
[ "$(cat "$PKG_DIR/TREE_MARKER" 2>/dev/null)" = "live-new-rc4" ] || problems="$problems 现网未保持原样"
[ "$("$NODE" "$PKG_DIR/lib/bin.js" --version 2>/dev/null)" = "0.3.0-rc.4" ] || problems="$problems 现网 version 被改"
[ "$(cat "$B2/dsh/TREE_MARKER" 2>/dev/null)" = "backup-wrong-version" ] || problems="$problems 备份未回位移"
[ "$("$NODE" "$B2/dsh/lib/bin.js" --version 2>/dev/null)" = "0.3.0-rc.2" ] || problems="$problems 备份版本内容被改"
[ -z "$(ls -d "$B2"/dsh-rolled-back-* 2>/dev/null)" ] || problems="$problems 失败后仍残留 rolled-back"
[ -f "$PENDING2" ] || problems="$problems 第二次失败后 pending 未保留"
[ "$(pending2_state)" = "2|0.3.0-rc.3|0.3.0-rc.4|$B2" ] || problems="$problems pending 状态不符：$(pending2_state)"
grep -qF "自动回滚未成功" "$LOG2" 2>/dev/null || problems="$problems 日志缺回滚失败结论"
grep -qF "不再自动重试" "$LOG2" 2>/dev/null || problems="$problems 日志缺不再自动重试"
grep -qF "保留 pending 供人工介入" "$LOG2" 2>/dev/null || problems="$problems 日志缺保留 pending 供人工介入"
if [ -z "$problems" ]; then
  echo "PASS  full-revert-2 第二次仍失败：exit 0，现网/备份完好，pending 保留且 rollbackAttempts=2，不再自动重试"
  pass=$((pass + 1))
else
  echo "FAIL  full-revert-2 $problems"
  sed 's/^/        /' "$LOG2" 2>/dev/null
  fail=$((fail + 1))
fi

# ── 场景 3：旧式纯代码备份 → cpSync + 假 npm 兜底 ────────────────────────────
rm -rf "$ROOT/lib"
H3="$ROOT/home-legacy"
S3="$H3/.dsh-restart-autostart"
B3="$S3/backups/dsh-legacy-code"
mkdir -p "$S3/logs" "$PKG_DIR"
make_tree "$PKG_DIR" "0.3.0-rc.4" "live-new-rc4" 1
make_tree "$B3/dsh" "0.3.0-rc.3" "backup-old-code" 0
write_pending "$H3" "$B3" "$ROOT"
NPM_LOG="$ROOT/npm-invoked.log"
: >"$NPM_LOG"
code="$(run_guard "$H3" PATH="$ROOT/fakebin:$PATH" FAKE_NPM_LOG="$NPM_LOG" FAKE_NPM_PKG_DIR="$PKG_DIR")"
LOG3="$S3/logs/autostart-$PORT.log"
problems=""
[ "$code" = "1" ] || problems="$problems exit=$code(期望1)"
[ "$(cat "$PKG_DIR/TREE_MARKER" 2>/dev/null)" = "backup-old-code" ] || problems="$problems 代码未恢复成旧备份"
[ "$("$NODE" "$PKG_DIR/lib/bin.js" --version 2>/dev/null)" = "0.3.0-rc.3" ] || problems="$problems 现网 version 非旧版"
[ "$(cat "$PKG_DIR/node_modules/old-dep/marker" 2>/dev/null)" = "old-dep" ] || problems="$problems 假 npm 未被调用或未补依赖"
grep -qF "install -g @deepseek-ai/dsh@0.3.0-rc.3 --prefix $ROOT" "$NPM_LOG" 2>/dev/null || problems="$problems npm 参数不符"
[ ! -e "$S3/upgrade-pending.json" ] || problems="$problems pending 未清除"
grep -qF "npm 已装回 0.3.0-rc.3" "$LOG3" 2>/dev/null || problems="$problems 日志缺 npm 已装回"
grep -qF "L1 通过" "$LOG3" 2>/dev/null || problems="$problems 日志缺 L1 通过"
if [ -z "$problems" ]; then
  echo "PASS  legacy-npm   旧式纯代码备份走 cpSync + npm 兜底，恢复旧版且 pending 已清"
  pass=$((pass + 1))
else
  echo "FAIL  legacy-npm  $problems"
  sed 's/^/        /' "$LOG3" 2>/dev/null
  fail=$((fail + 1))
fi

echo "----------------------------------------"
echo "$pass 通过 / $fail 失败"
[ "$fail" -eq 0 ] || exit 1
