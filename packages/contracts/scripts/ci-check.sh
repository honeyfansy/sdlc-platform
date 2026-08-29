#!/usr/bin/env bash
# S0-2 三端生成链 — CI 门禁检查
# 规则（契约冻结方案-S0.md §3.3）：
#   1. 生成物（src/generated/*）git 跟踪、禁止手改 —— 存在未提交改动即失败
#   2. 每次重新生成三端 → git diff 非空即失败（防手改生成物 + 防 schema 改了没同步）
# 用法：npm run check
set -euo pipefail
cd "$(dirname "$0")/.."

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "[ci-check] ERROR: 不在 git 仓库内，CI 门禁无法运行" >&2
  exit 1
fi

echo "[ci-check] 规则1: 生成物不得存在未提交改动（防手改）"
if ! git diff --quiet -- src/generated; then
  echo "[ci-check] ERROR: src/generated/ 存在未提交改动——生成物由 CI 生成，禁止手改" >&2
  git --no-pager diff --stat -- src/generated
  exit 1
fi
echo "[ci-check]   规则1 通过 ✔"

echo "[ci-check] 规则2: 重新生成三端后 git diff 必须为空"
bash scripts/generate.sh

if ! git diff --quiet; then
  echo "[ci-check] ERROR: 生成后 git diff 非空——schema 有改动未同步生成物，或生成物被手改" >&2
  git --no-pager diff --stat
  exit 1
fi
echo "[ci-check]   规则2 通过 ✔（生成物与 schema 完全一致）"

echo "[ci-check] OK: 三端生成链 CI 门禁全部通过"
