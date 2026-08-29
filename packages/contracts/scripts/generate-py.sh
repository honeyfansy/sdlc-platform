#!/usr/bin/env bash
# S0-2 三端生成链 — [Python] datamodel-code-generator
# 输入：src/schemas/*.schema.json（20 个，draft-07）
# 输出：src/generated/generated.py（pydantic v2，git 跟踪，禁止手改）
#
# 说明：dmcg 0.7x 对「目录输入 + 跨文件 $ref」默认走 modular（多文件）输出，
# 为保证单一 generated.py，先经 scripts/lib/bundle-schemas.mjs 聚合为
# 单文件 schema（$ref → #/definitions/<Title>），再用 --skip-root-model 只产出
# 20 个契约 model。
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON:-python3}"

if ! "$PY" -c "import datamodel_code_generator" 2>/dev/null; then
  echo "[generate-py] ERROR: datamodel-code-generator 未安装。请执行:" >&2
  echo "[generate-py]   python3 -m pip install --index-url https://pypi.org/simple -r requirements.txt" >&2
  exit 1
fi

VERSION="$("$PY" -c "from importlib.metadata import version; print(version('datamodel-code-generator'))")"
echo "[generate-py] datamodel-code-generator ${VERSION}"

mkdir -p src/generated

# 1) 聚合（与 TS 端同一份聚合视图）
BUNDLED="$(mktemp /tmp/dlc-bundled.XXXXXX.json)"
node scripts/lib/bundle-schemas.mjs --out "$BUNDLED"

# 2) 生成 pydantic v2 模型（单文件；--disable-timestamp + 自定义头保证可复现，
#    否则 dmcg 会在头注写入时间戳导致每次生成 git diff 非空，CI 门禁失效）
"$PY" -m datamodel_code_generator \
  --input "$BUNDLED" \
  --input-file-type jsonschema \
  --output src/generated/generated.py \
  --output-model-type pydantic_v2.BaseModel \
  --use-title-as-name \
  --skip-root-model \
  --target-python-version 3.10 \
  --reuse-model \
  --capitalise-enum-members \
  --disable-timestamp \
  --custom-file-header-path scripts/lib/generated_py_header.txt \
  --custom-file-header-mode replace
rm -f "$BUNDLED"

echo "[generate-py] OK: 20 个 schema → src/generated/generated.py"
