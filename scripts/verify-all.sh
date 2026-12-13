#!/usr/bin/env bash
# 一键全量验证：从 vendor 快照重建环境 → 质量门禁 → 两套端到端断言 → 清理。
# 全程在同一个 shell 会话内完成，不依赖 /tmp 跨调用持久、不依赖全局工具、不联网。
#
#   ./scripts/verify-all.sh
#   VERIFY_DIR=/path ./scripts/verify-all.sh
#   KEEP=1 ./scripts/verify-all.sh   # 保留验证目录便于排错
#   API_PORT=3011 MOCK_PORT=3999 ./scripts/verify-all.sh  # 固定端口
#
# 实现要点：
#  - 随机高位端口，避免与用户自己跑的实例冲突；
#  - 后台服务用 setsid 起独立进程组，退出时整组 kill，
#    否则残留进程会持有调用方的 stdout 管道，导致外层命令一直不返回。
set -uo pipefail

# Windows 原生（Git Bash/MSYS）跑不了本脚本：vendor 快照里是 Linux 原生二进制，
# 解压出的 .bin 与 esbuild/rollup 在 win32 上不可执行。不要假装支持，直接给替代路径。
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    cat >&2 <<'EOF'
✗ verify-all.sh 只支持 Linux / macOS / WSL。

Windows 原生请按顺序执行（首次需联网一次）：
  npm install
  npm run typecheck && npm run lint && npm run build
  # 终端 A
  npm run mock:upstream
  # 终端 B
  npm run verify:agent && npm run verify:loop && npm run verify:fs
  npm run verify:standard && npm run verify:retry && npm run verify:agent-ui
  npm run verify:team
EOF
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERIFY_DIR="${VERIFY_DIR:-/tmp/agent-client-verify}"
KEEP="${KEEP:-0}"

# 随机端口，避开常用端口与上次残留
API_PORT="${API_PORT:-$((20000 + RANDOM % 20000))}"
MOCK_PORT="${MOCK_PORT:-$((40000 + RANDOM % 20000))}"
BASE="http://127.0.0.1:${API_PORT}"

MOCK_PGID=""
SERVER_PGID=""

kill_group() {
  local pgid="$1"
  [ -z "$pgid" ] && return 0
  kill -TERM -- "-$pgid" 2>/dev/null || true
  sleep 0.4
  kill -KILL -- "-$pgid" 2>/dev/null || true
}

cleanup() {
  kill_group "$SERVER_PGID"
  kill_group "$MOCK_PGID"
  # 兜底：npm → sh → tsx 可能派生出不在同一进程组的孙进程，
  # 只要还活着就会持有调用方的 stdout 管道，必须全部清掉。
  for pid in $(ps -eo pid,cmd 2>/dev/null |
    awk -v d="$VERIFY_DIR" 'index($0, d) > 0 && /node|npm|tsx/ {print $1}'); do
    kill -KILL "$pid" 2>/dev/null || true
  done
  if [ "$KEEP" != "1" ]; then
    rm -rf "$VERIFY_DIR"
  fi
}
trap cleanup EXIT INT TERM

step() { printf '\n\033[1;36m== %s ==\033[0m\n' "$1"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

step "1/7 从 vendor 快照重建依赖（离线）"
rm -rf "$VERIFY_DIR"
mkdir -p "$VERIFY_DIR"
tar -xzf "$ROOT/vendor/node_modules.tar.gz" -C "$VERIFY_DIR" || die "快照解压失败"
[ -x "$VERIFY_DIR/node_modules/.bin/tsx" ] || die "快照缺少 tsx"
echo "  bins=$(ls "$VERIFY_DIR/node_modules/.bin" | wc -l) 个"

step "2/7 同步源码到验证目录"
(
  cd "$ROOT" || exit 1
  # 排除所有层级的 node_modules：主目录若有半残的子包链接，会覆盖快照里的正确解析
  tar \
    --exclude='node_modules' \
    --exclude='*/node_modules' \
    --exclude='./vendor' \
    --exclude='dist' \
    --exclude='*/dist' \
    --exclude='build' \
    --exclude='*/build' \
    --exclude='./install.log' \
    --exclude='data/agent.db' \
    --exclude='./.git' \
    -cf - .
) | tar -C "$VERIFY_DIR" -xf - || die "源码同步失败"
cp "$ROOT/package-lock.json" "$VERIFY_DIR/package-lock.json"
echo "  源码同步完成"

cd "$VERIFY_DIR" || die "无法进入验证目录"
rm -f data/verify.db

step "3/7 启动 mock 上游与后端服务"
echo "  backend  : $BASE"
echo "  mock     : http://127.0.0.1:$MOCK_PORT"

setsid env MOCK_PORT="$MOCK_PORT" node scripts/mock-upstream.mjs \
  </dev/null > mock.log 2>&1 &
MOCK_PGID=$!
setsid env PORT="$API_PORT" DB_PATH=data/verify.db DATA_DIR=data \
  npm run start:server </dev/null > server.log 2>&1 &
SERVER_PGID=$!

ready=0
for _ in $(seq 1 80); do
  if curl -sf --max-time 2 "$BASE/api/health" > /dev/null 2>&1 &&
     curl -sf --max-time 2 "http://127.0.0.1:$MOCK_PORT/health" > /dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "$ready" != "1" ]; then
  echo "--- server.log ---"; tail -30 server.log
  echo "--- mock.log ---"; tail -20 mock.log
  die "服务未能在 40s 内就绪"
fi
curl -sf "$BASE/api/health"; echo

step "4/7 质量门禁：typecheck / lint / build"
npm run typecheck || die "typecheck 未通过"
echo "  ✓ typecheck"
npm run lint || die "lint 未通过"
echo "  ✓ lint"
npm run build > build.log 2>&1 || { tail -30 build.log; die "build 未通过"; }
echo "  ✓ build"
tail -5 build.log

step "5/7 Agent 能力层端到端断言"
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT" \
  node scripts/verify-agent.mjs
AGENT_RESULT=$?

step "6/7 标准 Agent 能力断言（文件 / Todo / 上下文 / 审批）"
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-fs.mjs
FS_RESULT=$?
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-standard.mjs
STD_RESULT=$?
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-extras.mjs
EXTRAS_RESULT=$?
API_BASE="$BASE" node scripts/verify-mcp-catalog.mjs
MCP_RESULT=$?
API_BASE="$BASE" node scripts/verify-plugin-market.mjs
MARKET_RESULT=$?
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-context.mjs
CTX_RESULT=$?

step "7/7 阶段 2 最小闭环回归"
# verify-loop 的 MOCK_BASE 约定带 /v1
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-loop.mjs
LOOP_RESULT=$?
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-retry.mjs
RETRY_RESULT=$?
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-agent-ui.mjs
AGENT_UI_RESULT=$?
API_BASE="$BASE" MOCK_BASE="http://127.0.0.1:$MOCK_PORT/v1" \
  node scripts/verify-team.mjs
TEAM_RESULT=$?

printf '\n\033[1;36m== 汇总 ==\033[0m\n'
echo "  verify-agent : exit $AGENT_RESULT"
echo "  verify-fs    : exit $FS_RESULT"
echo "  verify-standard : exit $STD_RESULT"
echo "  verify-extras   : exit $EXTRAS_RESULT"
echo "  verify-mcp      : exit $MCP_RESULT"
echo "  verify-market   : exit $MARKET_RESULT"
echo "  verify-context  : exit $CTX_RESULT"
echo "  verify-loop  : exit $LOOP_RESULT"
echo "  verify-retry : exit $RETRY_RESULT"
echo "  verify-agent-ui : exit $AGENT_UI_RESULT"
echo "  verify-team  : exit $TEAM_RESULT"
echo "  typecheck / lint / build : 全部通过"
if [ "$AGENT_RESULT" -ne 0 ] || [ "$LOOP_RESULT" -ne 0 ] || [ "$FS_RESULT" -ne 0 ] || [ "$STD_RESULT" -ne 0 ] || [ "$EXTRAS_RESULT" -ne 0 ] || [ "$MCP_RESULT" -ne 0 ] || [ "$MARKET_RESULT" -ne 0 ] || [ "$CTX_RESULT" -ne 0 ] || [ "$RETRY_RESULT" -ne 0 ] || [ "$AGENT_UI_RESULT" -ne 0 ] || [ "$TEAM_RESULT" -ne 0 ]; then
  die "存在未通过的断言"
fi
printf '\033[1;32m✓ 全量验证通过\033[0m\n'
