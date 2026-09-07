#!/usr/bin/env bash
# ============================================================================
# ai-dlc-l2 本地启动器
#
# 统一一个配置：deploy/.env（本地维护，已 gitignore 不入库；模板 deploy/.env.example）。
# 本地进程（本脚本）与 docker compose 都读这一个文件，不再分 .env.test/.env.prod。
#
# 用法：./deploy/start.sh
# 行为：加载 deploy/.env 后，后台启动 sidecar(8000) → worker → api(3000)，
#       日志写入 deploy/logs/。web 前端单独启动：cd apps/web && npm run dev。
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${SCRIPT_DIR}/.env"

if [ ! -f "${ENV_FILE}" ]; then
  echo "✗ 缺少环境配置: ${ENV_FILE}" >&2
  echo "  请先执行：cp ${SCRIPT_DIR}/.env.example ${ENV_FILE} 并填入真实值" >&2
  exit 1
fi

echo "==> 加载环境配置: ${ENV_FILE}"
set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

# 本机特定补足（不进 .env）：DLC_LLM_API_KEY 从本机 claude settings 读 ANTHROPIC_AUTH_TOKEN。
if [ -z "${DLC_LLM_API_KEY:-}" ]; then
  DLC_LLM_API_KEY="$(python3 -c "import json,os; print(json.load(open(os.path.expanduser('~/.claude/settings.json'))).get('env',{}).get('ANTHROPIC_AUTH_TOKEN',''))" 2>/dev/null || true)"
  export DLC_LLM_API_KEY
fi

# 后台启动后端三服务（sidecar → worker → api），日志落 deploy/logs/
mkdir -p "${SCRIPT_DIR}/logs"
echo "==> 启动 sidecar(8000) / worker / api(${PORT:-3000}) …"

( cd "${ROOT_DIR}/packages/sidecar" && exec ./.venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 ) \
  >"${SCRIPT_DIR}/logs/sidecar.log" 2>&1 &

( cd "${ROOT_DIR}" && exec node packages/worker/dist/server.js ) \
  >"${SCRIPT_DIR}/logs/worker.log" 2>&1 &

( cd "${ROOT_DIR}" && exec node packages/api/dist/server.js ) \
  >"${SCRIPT_DIR}/logs/api.log" 2>&1 &

echo "==> 后端三服务已后台启动。日志：deploy/logs/{sidecar,worker,api}.log"
echo "==> web 前端请另行启动：cd apps/web && HOST=0.0.0.0 PORT=8001 npm run dev"
