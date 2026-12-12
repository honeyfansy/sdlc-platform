#!/usr/bin/env bash
# 本机开发/验证环境（一次性，可重跑）——解决「.venv 是别的机器拷来的、架构不对」这类坑。
#
# 背景：仓库里 packages/sidecar/.venv 曾在 Apple Silicon 上创建后被整目录拷到 Intel 机器，
# 里面的 pydantic_core 是 arm64 轮子，import 直接报
#   mach-o file, but is an incompatible architecture (have 'arm64', need 'x86_64')
# 且该目录缺 bin/，pytest 起不来。因此本脚本**不复用** .venv，另建本机原生环境。
#
# 用法：
#   bash scripts/dev-env.sh            # 建 .dev-venv 并装 sidecar + contracts 依赖
#   .dev-venv/bin/python -m pytest packages/sidecar/tests -q
#   PYTHON="$PWD/.dev-venv/bin/python" bash packages/contracts/scripts/generate-py.sh
#
# .dev-venv/ 已在 .gitignore 中，不进版本库。

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
VENV="$ROOT/.dev-venv"

PY="${PYTHON:-}"
if [ -z "$PY" ]; then
  for cand in python3.10 python3; do
    if command -v "$cand" >/dev/null 2>&1; then PY="$cand"; break; fi
  done
fi
if [ -z "$PY" ]; then
  echo "错误：找不到 python3。建议装 3.10（pyenv install 3.10.11）。" >&2
  exit 1
fi

echo "==> 解释器: $("$PY" -c 'import sys,platform;print(sys.version.split()[0], platform.machine(), sys.executable)')"

if [ ! -x "$VENV/bin/python" ]; then
  echo "==> 创建 $VENV"
  "$PY" -m venv "$VENV"
else
  echo "==> 复用已存在的 $VENV"
fi

# 顺序有讲究：contracts 的 requirements 钉的是 pydantic 2.12.5，sidecar 钉 2.13.5。
# 先装 contracts、后装 sidecar，让 sidecar 的版本胜出（测试按 sidecar 锁定版本跑）；
# dmcg 对 pydantic 只要求 >=1.10，兼容 2.13.x，无需为它降级。
echo "==> 安装 contracts 生成链依赖（datamodel-code-generator）"
"$VENV/bin/python" -m pip install -q --disable-pip-version-check -r packages/contracts/requirements.txt

echo "==> 安装 sidecar 依赖（覆盖 pydantic 到 sidecar 锁定版本）"
"$VENV/bin/python" -m pip install -q --disable-pip-version-check -r packages/sidecar/requirements.txt

echo "==> 自检"
"$VENV/bin/python" - <<'PY'
import sys, platform
import fastapi, pydantic, pytest
from importlib.metadata import version
print(f"  python   {sys.version.split()[0]} ({platform.machine()})")
print(f"  fastapi  {fastapi.__version__}")
print(f"  pydantic {pydantic.VERSION}")
print(f"  pytest   {pytest.__version__}")
print(f"  dmcg     {version('datamodel-code-generator')}")
PY

cat <<'EOF'

==> 完成。常用命令：
    .dev-venv/bin/python -m pytest packages/sidecar/tests -q
    PYTHON="$PWD/.dev-venv/bin/python" bash packages/contracts/scripts/generate-py.sh
    node packages/contracts/scripts/contract-regression.ts
EOF