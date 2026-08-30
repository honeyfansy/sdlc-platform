# S0-4 Architecture Test 骨架 — 架构纪律自动检查（AT-1 ~ AT-6）

> 位置：`packages/contracts/scripts/architecture-check.ts`（零依赖，Node ≥ 24 类型剥离直接运行）
> 依据：《契约冻结方案-S0.md》§五 ｜《系统架构设计报告-ai-dlc-l2-v1.md》ADR-002/003/004
> ｜《Phase6-FR06封口…GATE_BLOCKED-HTTP映射.md》契约#3 修订 5（C1~C5）

## 一、六条规则与实现

| # | 规则 | 实现（本脚本） | 配套 |
|---|---|---|---|
| AT-1 | 禁跨包引用（仅允许 import contracts） | 扫描 import/require 语句：`@dlc/*` 仅允许矩阵内契约包；相对导入不得逃逸出本包 | eslint `dlc/no-cross-package-imports`（S0-3 `eslint.config.js`） |
| AT-2 | 禁 02/03 侧读配置库 | 静态检查 orc-gate/orc-human：禁 import `@dlc/orc-config`（含相对路径）+ 禁调用配置读取 API（`mergeAndLock/getConfigSnapshot/readConfig…`，含经注入绕过 import 检查的调用面） | — |
| AT-3 | 禁旁路状态机 | 非 orc-flow 包：禁 import 转移 API 符号（`StageStateMachine/transit`）、禁直写 StageState 字段（`.status =` / `setStatus` / `pipeline.stages[...].status =`） | — |
| AT-4 | 边车禁自建锁 | 扫描 `sidecar/**/*.py`：`threading.Lock / asyncio.Lock / multiprocessing.Lock / fcntl.flock / GET_LOCK / filelock` 等；行内 `# arch:allow-lock` 显式豁免 | 未来可下沉 ruff/flake8 自定义规则 |
| AT-5 | 写命令必须带 requestId | 静态：含 `requestId` 属性的写命令 schema 必须列入 `required`；运行时：`assertRequestId()`（32 位十六进制内容哈希，FR-01） | schema 已 required（S0 schema #12 CommandEnvelope） |
| AT-6 | GATE_BLOCKED 走 200 业务体 | 静态：业务状态与 4xx 码同现即违规；契约模块 `http-mapping.ts` 恒 200；单测断言 | 契约#3 修订 5（C1~C5） |

依赖边界矩阵（`RULE_CONFIG.at1`）：所有包可 import `@dlc/contracts`；`orc-*` 编排层包额外允许 `@dlc/contracts-internal`（StageState，仅 01 可写，见 AT-3）；api/worker 为叶子。

## 二、运行方式

```bash
pnpm arch:check             # 真实仓库扫描（packages/* + sidecar），6 条规则全绿 exit 0
pnpm arch:check:selftest    # 自检：at-fixtures 违规样例全捕获 + 合规样例零误报
pnpm arch:check:json        # 扫描 + 写 reports/architecture-check-report.json
pnpm test:at                # AT 单测（node:test，13 用例）
```

单测文件：`packages/contracts/tests/at5.request-id.test.ts`、`at6.http-mapping.test.ts`、`architecture-check.test.ts`。

## 三、违规/合规样例（at-fixtures）

- `at-fixtures/violation/`：6 条规则 × 各自反面样例（含 AT-2 的"仅调用面"绕过样例、跨包相对导入样例等）
- `at-fixtures/compliant/`：6 条规则 × 正面样例（含 orc-flow 属主写状态的合规样例、边车无锁样例）
- 自检判据：`violationCaught`（指定违规全部命中）+ `falsePositiveCheck`（compliant 目录零命中）

## 四、扩展点

- **新增规则**：`RULES` 数组加一项 `{ id, name, fn(pkgRoot, files) → Violation[] , exts }`，并补 `SELF_TEST_CASES` 样例。
- **放宽/收紧**：改 `RULE_CONFIG`（如 AT-1 允许矩阵、AT-2/AT-3 模式清单、AT-4 锁模式清单）。
- **eslint 协同**：AT-1 已由 S0-3 `eslint.config.js` 的 `dlc/no-cross-package-imports` 落地（与本文矩阵一致）；`contracts-internal` 包创建后两端同时追加白名单。
- **Python 侧**：sidecar 落地后，可把 AT-4 模式清单下沉为 ruff/flake8 自定义规则，本脚本保持为 CI 双保险。

## 五、与 S0 其他子任务边界

- 本脚本不依赖 pnpm/turbo 拓扑，扫描文件系统 import 语句；S0-3 落盘后自动覆盖全部包（已验证）。
- S0-3 的 eslint 规则覆盖 AT-1 的 import 面；本脚本补充 AT-2~AT-6 及 AT-1 的相对路径逃逸检查。
- 已知 Node ≥ 21 行为：`node --test <dir>` 会把目录参数当 glob 处理（匹配目录本身而非文件），
  测试脚本须用 glob 形式 `node --test "tests/*.test.ts"`（root `test:at` 与 contracts `test` 已按此修正）。
