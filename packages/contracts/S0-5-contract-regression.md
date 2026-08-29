# S0-5 契约回归测试框架（contract-regression）

> 目的：契约升级不破坏兼容性。任何 schema 改动在合入前必须通过回归：
> 签名兼容性检查（破坏性变更显式拦截）+ fixtures 样例校验（ajv）+ 版本递增规则。

## 快速开始

```bash
# 从仓库根目录
pnpm contract:test             # 全量回归（fixtures + 签名兼容性 + 版本建议）
pnpm contract:simulate         # 破坏性变更模拟自检（改必填为可选等 8 场景）
pnpm contract:update-snapshots # 重建基线签名快照（首次 / 有意升级后）
pnpm contract:bump             # 交互式递增 contractVersion 并重建基线
```

等价于在 `packages/contracts` 下直接 `node scripts/contract-regression.ts [--flag]`。

## 目录结构

```
packages/contracts/
├── scripts/
│   ├── contract-regression.ts     # 回归入口（CLI）
│   └── lib/
│       ├── signature.ts           # 签名快照提取 + 兼容性比较（核心规则）
│       └── version.ts             # contractVersion 解析/递增/建议
├── src/
│   ├── schemas/*.schema.json      # 20 个契约（单一事实源，S0-1 定稿）
│   ├── fixtures/*.fixtures.json   # 每个 schema：合法样例 + 非法样例（ajv 校验）
│   └── snapshots/<version>/       # 基线签名快照（git 入库，CI 对比用）
└── reports/contract-regression.json  # 最近一次回归的机器可读报告（gitignore）
```

## 1. 签名快照（signature.ts）

对每个 schema 提取规范化签名：

- 根级：`type`、`required`（排序）、`additionalProperties`
- 每个属性：`type`、`$ref`、`enum`（排序去重）、`pattern`、`format`、
  `minimum`/`maximum`/`minItems`、`additionalProperties`、`items`、嵌套 `properties`/`required`

基线快照由 `pnpm contract:update-snapshots` 生成，存放在
`src/snapshots/<contractVersion>/`（当前 `1.0.0`），随代码入库。

## 2. 兼容性规则（升级对比）

| 变更 | 判定 | 版本 |
|---|---|---|
| 新增**可选**字段 | 兼容 ✅ | minor |
| 枚举**扩张**（新增允许值） | 兼容 ✅ | minor |
| 约束**放宽**（移除 pattern/format、minimum 下调、maximum 上调、additionalProperties false→true） | 兼容 ✅ | minor |
| 删除字段 | 破坏 ❌ | major |
| 字段**类型**变更 | 破坏 ❌ | major |
| `required` 集合变动（**必填↔可选，双向**） | 破坏 ❌ | major |
| 枚举**收缩**（移除允许值） | 破坏 ❌ | major |
| 约束**收紧**（新增/变更 pattern/format、minimum 上调、maximum 下调、minItems 上调、additionalProperties true→false） | 破坏 ❌ | major |

> 关键约定（契约冻结口径）：`required` 集合一旦冻结，**必填→可选同样视为破坏性**
> （下游依赖"字段必然存在"的保证被移除）。`pnpm contract:simulate` 的第一条场景
> `required-to-optional` 即验证此规则。

## 3. fixtures 样例库

`src/fixtures/<schema>.fixtures.json`，结构：

```json
{ "valid": [ ... ], "invalid": [ ... ] }
```

- `valid`：必须全部通过 ajv（draft-07 + ajv-formats，含跨 schema `$ref`）
- `invalid`：必须全部被拒（缺必填、枚举外值、类型错、pattern/format 不符、越界、多余字段等）

当前覆盖：20 schema × （合法 41 条 + 非法 46 条），全部通过。

## 4. 版本管理（version.ts）

- `contractVersion` 记录于 `packages/contracts/package.json`（当前 `1.0.0`）
- 规则：破坏性 → `major+1`；兼容 → `minor+1`；无签名变化（仅文档/描述）→ `patch+1`
- 回归发现签名变化但版本未递增时，输出提示并建议 `pnpm contract:bump <level>`

## 5. 回归输出（JSON）

```jsonc
{
  "compatCheck": { "status": "pass|warning|fail", "verdicts": {...}, "recommendedBump": "...", "schemas": [...] },
  "fixtures": { "status": "pass|fail", "valid": {...}, "invalid": {...}, "details": [...] },
  "regressionScript": "packages/contracts/scripts/contract-regression.ts",
  "breakingChangeDetected": true|false,
  "issues": [ ... ]
}
```

`--json` 输出纯净 JSON 到 stdout；默认模式同时输出人类可读摘要并写入
`reports/contract-regression.json`。

## 6. 典型流程

```bash
# 改 schema → 先跑回归看兼容性
pnpm contract:test
#   破坏性变更 → 提示 bump major，合入前必须走评审
pnpm contract:bump major
#   兼容变更   → 提示 bump minor
pnpm contract:bump minor
# 重建基线快照并入库
git add packages/contracts/src/snapshots packages/contracts/package.json
```

CI 建议：`pnpm contract:test` 非 0 退出即拦截合并。
