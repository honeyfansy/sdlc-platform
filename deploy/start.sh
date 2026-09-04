#!/usr/bin/env bash
# ============================================================================
# ai-dlc-l2 分环境启动器
#
# 通过环境变量 DLC_ENV（test | prod）决定加载哪套配置，对齐 cadence 的
# `java -Denv=t2|prod`（Spring profile 机制）—— 一套代码、多套配置、环境变量切换。
#
# 用法：
#   DLC_ENV=test ./deploy/start.sh      # 测试环境（缺省 DLC_ENV 默认 test）
#   DLC_ENV=prod ./deploy/start.sh      # 生产环境
#
# 行为：加载 deploy/.env.$DLC_ENV 后，依次后台启动 sidecar(8000) → worker → api(3000)，
#       日志写入 deploy/logs/。web 前端单独启动：测试 `npm run dev`，生产 dist + nginx。
# ============================================================================
set -euo pipefail

# 1. 环境选择：DLC_ENV 环境变量决定（缺省 test）
DLC_ENV="${DLC_ENV:-test}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${SCRIPT_DIR}/.env.${DLC_ENV}"

if [ ! -f "${ENV_FILE}" ]; then
  echo "✗ 缺少环境配置: ${ENV_FILE}（请检查 DLC_ENV=${DLC_ENV}，只支持 test / prod）" >&2
  exit 1
fi

echo "==> 加载环境配置: DLC_ENV=${DLC_ENV} ← ${ENV_FILE}"
set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a
export DLC_ENV

# 2. 本机特定覆盖（不进版本库）：
#    - DLC_LLM_API_KEY：测试机从本机 claude settings 读 ANTHROPIC_AUTH_TOKEN；
#    - DLC_OPENHANDS_WORKSPACE：默认 deploy/openhands-workspace。
if [ -z "${DLC_LLM_API_KEY:-}" ]; then
  DLC_LLM_API_KEY="$(python3 -c "import json,os; print(json.load(open(os.path.expanduser('~/.claude/settings.json'))).get('env',{}).get('ANTHROPIC_AUTH_TOKEN',''))" 2>/dev/null || true)"
  export DLC_LLM_API_KEY
fi
if [ -z "${DLC_OPENHANDS_WORKSPACE:-}" ]; then
  DLC_OPENHANDS_WORKSPACE="${SCRIPT_DIR}/openhands-workspace"
  export DLC_OPENHANDS_WORKSPACE
fi

# 3. 后台启动后端三服务（sidecar → worker → api），日志落 deploy/logs/
mkdir -p "${SCRIPT_DIR}/logs"
echo "==> 启动 sidecar(8000) / worker / api(${PORT:-3000}) …"

( cd "${ROOT_DIR}/packages/sidecar" && exec ./.venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 ) \
  >"${SCRIPT_DIR}/logs/sidecar.log" 2>&1 &

( cd "${ROOT_DIR}" && exec node packages/worker/dist/server.js ) \
  >"${SCRIPT_DIR}/logs/worker.log" 2>&1 &

( cd "${ROOT_DIR}" && exec node packages/api/dist/server.js ) \
  >"${SCRIPT_DIR}/logs/api.log" 2>&1 &

echo "==> 后端三服务已后台启动。日志：deploy/logs/{sidecar,worker,api}.log"
echo "==> web 前端请另行启动：测试环境 cd apps/web && HOST=0.0.0.0 PORT=8001 npm run dev"
