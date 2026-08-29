#!/usr/bin/env bash
# S0-2 三端生成链 — 一键生成三端 + 自检
#   [TS]     json-schema-to-typescript → src/generated/types.ts
#   [Python] datamodel-code-generator   → src/generated/generated.py
#   [L1]     ajv (draft-07)             → src/validate.ts（运行时入口）
# 用法：npm run generate
set -euo pipefail
cd "$(dirname "$0")/.."

export npm_config_cache="${npm_config_cache:-/tmp/npm-cache}"

echo "== S0-2 三端生成链 =="
echo "[1/5] TS 类型生成（json-schema-to-typescript 15.0.4）"
node scripts/generate-ts.mjs

echo "[2/5] Python pydantic 生成（datamodel-code-generator 0.76.0）"
bash scripts/generate-py.sh

echo "[3/5] TS 类型编译期自检（tsc -p tsconfig.generated.json + sample 类型断言）"
./node_modules/.bin/tsc --noEmit -p tsconfig.generated.json

echo "[4/5] L1 ajv 运行时校验自检（20 schemas + StageResult 样本）"
node scripts/verify.mjs

echo "[5/5] Python pydantic 自检（generated.py 解析 StageResult 样本）"
python3 scripts/verify-py.py

echo ""
echo "== 三端生成完成 =="
