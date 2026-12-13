# AGENTS.md — 本仓库的跨 agent 约定

> 给所有在这个仓库里干活的 AI agent（workbuddy / Claude Code / Codex / 豆包 …）看的。
> 只放**会让人踩坑、或反复重新研究**的事实与命令。会话溯源不在这里，见文末。
>
> 规则：踩一次坑就往这里加一行，别让下一个 agent 重踩。

## 本机验证环境（Intel macOS，2026-12-12 核实）

```bash
bash scripts/dev-env.sh                 # 建 .dev-venv（原生架构），装 sidecar + contracts 依赖
.dev-venv/bin/python -m pytest packages/sidecar/tests -q
```

- **不要用 `packages/sidecar/.venv`**：那是 Apple Silicon 上建的，被整目录拷到本机，`pydantic_core`
  是 arm64 轮子，import 直接报 `incompatible architecture (have 'arm64', need 'x86_64')`，且缺 `bin/`。
  正确做法就是 `scripts/dev-env.sh`。
- `scripts/dev-env.sh` 的安装顺序有讲究：contracts 的 requirements 钉 `pydantic==2.12.5`，sidecar 钉
  `2.13.5`；先 contracts 后 sidecar，让 sidecar 版本胜出。`datamodel-code-generator` 兼容 2.13.x。

## 工具链的真实路径（`.bin` 有断链，别直接调 `npx`）

```bash
# TypeScript 类型检查（root node_modules/typescript 是断链，bin/tsc 不存在）
node node_modules/.pnpm/typescript@5.9.3/node_modules/typescript/lib/tsc.js --noEmit -p <pkg>/tsconfig.json

# vitest（在各 package 目录下执行）
node ../../node_modules/vitest/vitest.mjs run
```

## 契约改动（`packages/contracts`）必须同一次提交

改 `src/schemas/*.schema.json` 后，**三端生成物 + 快照 + 版本号**要在同一个 commit 里：

```bash
node packages/contracts/scripts/generate-ts.mjs                                  # TS
PYTHON=".dev-venv/bin/python" bash packages/contracts/scripts/generate-py.sh      # pydantic
node packages/contracts/scripts/verify.mjs                                       # ajv 自检
node packages/contracts/scripts/contract-regression.ts                           # 回归（必须全绿）
node packages/contracts/scripts/contract-regression.ts --bump minor|major        # 递版本 + 重建基线快照
```

- `package.json` 的 `build` 脚本会调到断链的 `tsc`，**改契约后重建 dist 要手动两步**：
  `node node_modules/.pnpm/typescript@5.9.3/node_modules/typescript/lib/tsc.js -p packages/contracts/tsconfig.build.json`
  → `node packages/contracts/scripts/copy-schemas.mjs`。下游包（worker/api）读的是 `dist`，不重建会报
  「属性不存在」这类假错误。
- 生成链可复现：不改 schema 重跑 `generated.py` 应零 diff，否则说明环境不对，别继续。
- **包间类型/测试失败先怀疑 dist 陈旧**：`orc-config` / `orc-gate` / `knowledge-base` 等的 `dist` 落后于 `src` 时，
  api 会以 `X is not a constructor`、`Y is not a function`、`has no exported member` 的形式炸一批测试
  （曾误判为「api 58 条测试长期失败」）。修法：进该包 `node ../../node_modules/.pnpm/typescript@5.9.3/node_modules/typescript/lib/tsc.js -p tsconfig.json`，
  再跑测试。判断依据：报错里的名字在 `src` 里能 grep 到、在 `dist` 里 grep 不到。

## 约定

- 契约版本口径以 `docs/README.md` 的「权威口径表」为准，别信散落在旧文档里的版本号。
- 架构决策写在 `docs/design/ADR-*.md`，落地状态写在 ADR 自己的「落地状态」表里；
  改完代码顺手更新那张表，否则下一个人会以为没做。

## 会话溯源

跨 agent 的会话时间线在 `~/agent-timeline/`（`python3 ~/agent-timeline/scan.py`）。
它只记「谁在哪个会话里做过什么」，**不记环境事实与踩坑**——这类信息写回本文件。