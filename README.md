# sdlc-platform — ai-dlc-l2 编排层 monorepo（S0-3 脚手架）

pnpm workspace + turbo 多包结构（契约冻结方案-S0 §四）。Node >= 24，pnpm 8。

## 包结构

| 包 | 说明 | 依赖边界（AT-1） |
|---|---|---|
| `@dlc/contracts` | 契约单一事实源：20 个 schema + 生成链（TS/pydantic/ajv）+ AT 运行时 | 叶子包，禁 import 其他 @dlc/* |
| `@dlc/orc-flow` | M-ORC-01 流程引擎（状态机唯一写者） | 仅 `@dlc/contracts` |
| `@dlc/orc-gate` | M-ORC-02 门禁编排 | 仅 `@dlc/contracts` |
| `@dlc/orc-human` | M-ORC-03 人工把关 | 仅 `@dlc/contracts` |
| `@dlc/orc-artifact` | M-ORC-04 产物契约库 | 仅 `@dlc/contracts` |
| `@dlc/orc-config` | M-ORC-05 配置管理 | 仅 `@dlc/contracts` |
| `@dlc/api` | Fastify 控制面 | 仅 `@dlc/contracts` |
| `@dlc/worker` | Temporal worker | 仅 `@dlc/contracts` |
| `packages/sidecar/` | Python 边车（**不进 workspace**） | 共享 `generated.py`（AT-4 禁自建锁） |

## 常用命令

```bash
pnpm install          # 安装（npm_config_cache=/tmp/npm-cache 可用）
pnpm build            # turbo 全量构建（contracts 先行，拓扑依赖）
pnpm test             # turbo 全量测试（vitest + contracts 的 node --test AT 套件）
pnpm lint             # turbo 全量 lint（含 dlc/no-cross-package-imports 边界规则）
pnpm generate         # contracts 三端生成链（TS + pydantic + ajv 自检）
pnpm arch:check       # S0-4 架构纪律静态检查（AT-1~AT-6）
pnpm arch:check:selftest  # AT 规则自检（违规必捕获/合规零误报）
```

## 目录速览

```
packages/contracts/src/schemas/   ← 20 个 *.schema.json（唯一事实源）
packages/contracts/src/generated/ ← 生成物 types.ts / generated.py（git 跟踪，禁手改）
turbo.json                        ← build/test/lint/generate 任务管线
tsconfig.base.json                ← 各包 tsconfig 的公共底座（严格模式）
eslint.config.js                  ← flat config + 自定义包边界规则（AT-1）
```
