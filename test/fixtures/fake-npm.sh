#!/bin/sh
# 假 npm —— 给升级/回滚回归测试用（test/upgrade-install.test.mjs）。
#
# 只在测试临时目录里运行，绝不触碰真实前缀：
#   - FAKE_NPM_LOG：每次调用的原始参数追加一行（用于断言参数与「回滚不依赖 npm」）；
#   - FAKE_NPM_ALLOWED_ROOT：安全闸，--prefix 不在这个临时前缀根下就直接拒绝（exit 97）；
#   - FAKE_NPM_MODE（或 FAKE_NPM_MODE_FILE 指向的文件，每次调用现读）：
#       ok            写出完整包树并成功退出
#       wrong-version 写出「版本不符」的完整包树并成功退出（触发 verifyL1 失败）
#       fail          写出半截包树、打印 npm 错误并 exit 1
#       slow          写出完整包树 → 写 started 信号 → 睡 FAKE_NPM_SLEEP_MS → 成功退出
#       hang          写出完整包树 → 写 started 信号 → exec sleep 直到被超时 SIGKILL
#   - FAKE_NPM_STARTED_FILE：stage 树写完后落一个信号文件，供测试在「安装进行中」做断言；
#   - FAKE_NPM_WRONG_VERSION：wrong-version 模式写出的版本号（默认 9.9.9）。
#
# 注意 hang 模式用 exec：sleep 直接替换 shell 进程，超时 SIGKILL 能立即杀掉它并关闭管道，
# 不会因为孙进程还握着 stdout/stderr 而让父进程的 close 事件拖延到 sleep 自然结束。

LOG="${FAKE_NPM_LOG:-}"
if [ -n "$LOG" ]; then
  printf '%s\n' "$*" >> "$LOG"
fi

PREFIX=""
TARGET=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      PREFIX="${2:-}"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#--prefix=}"
      shift
      ;;
    *)
      case "$1" in
        *@*) TARGET="$1" ;;
      esac
      shift
      ;;
  esac
done

ALLOWED="${FAKE_NPM_ALLOWED_ROOT:-}"
if [ -n "$ALLOWED" ]; then
  case "$PREFIX" in
    "$ALLOWED"|"$ALLOWED"/*) ;;
    *)
      printf 'FAKE_NPM_VIOLATION: --prefix=%s 不在允许的临时根 %s 下，拒绝写入\n' "$PREFIX" "$ALLOWED" >&2
      exit 97
      ;;
  esac
fi

if [ -z "$PREFIX" ]; then
  printf 'FAKE_NPM_ERROR: 缺少 --prefix\n' >&2
  exit 98
fi

VERSION="${TARGET##*@}"
if [ -z "$VERSION" ] || [ "$VERSION" = "$TARGET" ]; then
  VERSION="${FAKE_NPM_DEFAULT_VERSION:-0.0.0}"
fi

MODE="${FAKE_NPM_MODE:-ok}"
if [ -n "${FAKE_NPM_MODE_FILE:-}" ] && [ -f "$FAKE_NPM_MODE_FILE" ]; then
  MODE="$(cat "$FAKE_NPM_MODE_FILE")"
fi

SLEEP_MS="${FAKE_NPM_SLEEP_MS:-1500}"
SLEEP_SEC="$(awk -v ms="$SLEEP_MS" 'BEGIN { printf "%.3f", ms / 1000 }' 2>/dev/null)"
if [ -z "$SLEEP_SEC" ]; then SLEEP_SEC=1; fi

write_tree() {
  TREE_VERSION="$1"
  PKG_DIR="$PREFIX/lib/node_modules/@deepseek-ai/dsh"
  BOOT_DIR="$PKG_DIR/node_modules/@deepseek-ai/dsh-app-boot"
  mkdir -p "$PKG_DIR/lib" "$BOOT_DIR" "$PREFIX/bin"
  printf '{\n  "name": "@deepseek-ai/dsh",\n  "version": "%s"\n}\n' "$TREE_VERSION" > "$PKG_DIR/package.json"
  printf 'console.log("%s");\n' "$TREE_VERSION" > "$PKG_DIR/lib/bin.js"
  printf '{\n  "name": "@deepseek-ai/dsh-app-boot",\n  "version": "%s",\n  "fakeNpm": true\n}\n' "$TREE_VERSION" > "$BOOT_DIR/package.json"
  printf '%s\n' "$TREE_VERSION" > "$PKG_DIR/lib/fake-npm-marker.txt"
  rm -f "$PREFIX/bin/dsh"
  ln -s "../lib/node_modules/@deepseek-ai/dsh/lib/bin.js" "$PREFIX/bin/dsh"
}

signal_started() {
  if [ -n "${FAKE_NPM_STARTED_FILE:-}" ]; then
    printf '%s %s %s\n' "$MODE" "$TARGET" "$PREFIX" > "$FAKE_NPM_STARTED_FILE"
  fi
}

case "$MODE" in
  ok)
    write_tree "$VERSION"
    printf 'added 1 package in 0.1s\n'
    exit 0
    ;;
  wrong-version)
    write_tree "${FAKE_NPM_WRONG_VERSION:-9.9.9}"
    printf 'added 1 package in 0.1s\n'
    exit 0
    ;;
  fail)
    # 故意留下半截树：installStaged 失败后必须自己清理暂存目录。
    write_tree "$VERSION"
    printf 'npm error code E404\nnpm error 404 Not Found - fake npm failure\n' >&2
    exit 1
    ;;
  slow)
    write_tree "$VERSION"
    signal_started
    sleep "$SLEEP_SEC"
    printf 'added 1 package in 0.1s\n'
    exit 0
    ;;
  hang)
    write_tree "$VERSION"
    signal_started
    exec sleep "${FAKE_NPM_HANG_SECONDS:-10}"
    ;;
  *)
    printf 'fake-npm: 未知模式 %s\n' "$MODE" >&2
    exit 1
    ;;
esac
