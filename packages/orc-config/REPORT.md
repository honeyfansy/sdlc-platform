# @dlc/orc-config — P2 M-ORC-05 配置管理 交付报告

## 1. 实现了什么

`ConfigServiceImpl implements ConfigService`（`@dlc/contracts-internal` 接缝 I-16~I-19），四个方法全实现：

| 方法 | 对应需求 | 实现要点 |
|---|---|---|
| `mergeAndLock` | F-1001/1002/1003 | global→team→project 三层合并，产出 `ProjectTemplateSnapshot`（nodes + stageConfigs）并锁定 `templateRef` 版本 |
| `validate` | F-1005 | 无环（Kahn 拓扑排序）/ 依赖合法（引用存在 + 输入满足性）/ 阶段齐备（唯一起点、≥1 终点、必做阶段、节点配置齐备）/ 连通性（BFS） |
| `publish` | F-1004 | draft→in-review→active 逐步流转；**不可从 draft 直接 active**；in-review→active 前置 F-1005 校验；新版本 active 后旧 active 转 superseded |
| `resolveStageConfig` | I-19 | 从快照解析某 stageId 的合并后 `StageConfig`，未知 stageId 抛 `STAGE_NOT_FOUND` |

### 模块结构（src/）
- `stage-library.ts` — F-1000a 阶段库（9 预置阶段：`prepare|req|arch|test-prep|test-case|dev|test|doc|cicd`），每阶段带默认产物类型 / 门禁默认 / 人工把关默认 / 提示词默认 / 默认 mode / 默认 optional / 必做标记；含内置默认全局模板 `global/dlc-default`（六阶段 + 测试准备/用例生成，不含 CI/CD）。
- `merger.ts` — 三层合并核心：常规配置（产物/提示词/人工把关）就近覆盖 `project>team>global>阶段库`；**门禁只严不松**（L1 schema 为全局底线不可替换、L2 规则取并集只增不减、L3 可 shadow→block 升级不可回退，降严抛 `ConfigError(GATE_RELAXATION)`）。
- `validator.ts` — F-1005 校验（纯函数，可独立测试）。
- `template-repository.ts` — `TemplateRepository` 接口（get/save/list）+ `InMemoryTemplateRepository`（Map，深拷贝；真实 RDS MySQL 留集成阶段）。
- `config-service.ts` — `ConfigServiceImpl` + `createConfigService` 工厂 + 项目微调边界（不得新增阶段/改依赖/改库引用/跳过必做阶段）。
- `errors.ts` — `ConfigError`（带机器可读 `code`）。

### 关键语义决策
- **门禁合并**：`StageConfig.gates: GateConfig[]` 输出单条"有效合并链"（L1/L2/L3 融合后的最严配置），规则并集落在一个 `l2.rules` 数组；L1 用全局底线 schema、上层替换即拒绝（无法证明更严，加严走 L2）。
- **必做阶段集合**：`prepare|req|arch|test-case|dev|test|doc`（test-prep/cicd 可选），在阶段库 `mandatory` 字段声明；缺失 / optional=true / mode=skip 均校验失败。
- **mode=skip 节点保留在快照**（不删节点），由引擎运行时按 `status='skipped'` 处理；必选依赖指向 skip 上游在 F-1005 直接报输入不满足。
- **全局底线解析**：仓库取 `scope=global && id=globalBaselineId`（默认 `global/dlc-default`）的非 superseded 模板（优先 active、版本最高）；仓库无则回退内置默认全局模板（底线 = 阶段库默认）。

## 2. 接口一致性

- `ConfigServiceImpl implements ConfigService` 显式标注，TS 结构检查保证与接缝一致；四个方法签名与 `seams.ts` 完全一致，未增删改。
- 只 import `@dlc/contracts`（全部 `import type`）+ `@dlc/contracts-internal`（`import type`）；无任何其他 orc-* 依赖（AT-1，eslint 规则 + `pnpm lint` 验证通过）。
- `TemplateRepository` 为本包内部抽象（真实 DB 隔离在接口后），非接缝的一部分。

## 3. 单测覆盖（vitest，54 个用例，全绿）

| 文件 | 覆盖点 |
|---|---|
| `tests/merge.test.ts`（18） | 三层就近覆盖；门禁只严不松（L2 并集、L3 升级允许、L3 降严被拒、L1 替换被拒、空规则无法放松底线）；项目微调边界（新增阶段/改依赖/改库引用/跳过必做阶段被拒、可选阶段可 skip）；快照锁定；内置全局兜底；引用模板不存在/非 active；库外 libraryRef 被拒 |
| `tests/validate.test.ts`（17） | 合法模板通过；环/自环；依赖不存在；输入不满足（产物类型越界、必选依赖上游 skip）；缺必做阶段、必做 optional/skip；多起点/无起点/无终点；断连不可达；空模板；stageId 重复；配置齐备（空 promptRef、非法 L3 mode） |
| `tests/publish.test.ts`（9） | draft→in-review→active；不可一步到 active；旧 active 转 superseded；已 active/superseded 不可再发布；in-review 校验不过禁止 active；draft 提交评审不校验；未保存不可发布；changelog 随版本生效 |
| `tests/config-service.test.ts`（5） | resolveStageConfig 解析/异常/一致性；publish→mergeAndLock→resolve 全链路；`ConfigService` 接缝结构兼容 |
| `tests/stage-library.test.ts`（5） | 9 阶段齐全；默认产物/门禁/人工默认符合 §5.3 表；内置默认全局模板通过 F-1005 |

## 4. 验证命令（真实执行输出）

```
pnpm --dir packages/orc-config test   → Test Files 5 passed | Tests 54 passed
pnpm --dir packages/orc-config lint   → 无输出（0 error）
pnpm --dir packages/orc-config build  → tsc -p tsconfig.json（exit 0）
```

依赖变更：`dependencies` + `@dlc/contracts-internal: workspace:*`；`devDependencies` + `vitest ^4.1.11`、`@types/node ^24.13.3`（仿 orc-flow/observability 既有模式，`pnpm install` 已执行，pnpm-lock.yaml 增量更新）。未改动 contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json / pnpm-workspace.yaml。

## 5. 遗留 TODO(seams) 与发现的问题

1. **`HumanGateConfig.nodes` 枚举缺口**（`stage-library.ts` 中 test-prep 注释 + `merger.ts`）：契约#4 的 `nodes` 枚举只有 `'dev-verify'|'doc-archive'|'test-case-review'`，缺"测试策略 review"节点；当前 test-prep 策略 review 用 `blocking:true` 表达，`nodes` 留空。接缝未改（冻结），交集成阶段裁决是否扩枚举。
2. **humanGate 是否纳入只严不松未定义**（`merger.ts` TODO(seams)）：F-1002 只写明 L1/L2/L3 门禁只严不松；人工把关（Gate C）当前按常规配置就近覆盖（如项目可关闭全局默认开启的人工节点）。语义合理性交集成阶段裁决。
3. **L1 schema 单值限制**：`GateConfig.l1.schema` 是单字符串，无法表达"多 schema 并集"，故 L1 采用"全局底线不可替换"策略（替换视为降严被拒，加严走 L2 规则）。若未来需要多 schema 并存，`StageConfig.gates` 数组可承载多条链。
4. **promptRef 解析范围**：F-1005 只做非空/格式检查；真实提示词仓库不在接缝内（`ConfigService` 无提示词存储接口），完整解析留集成阶段。
5. **mergeAndLock 不做 F-1005 校验**：按设计"校验不过不允许发布"（publish 到 active 前置），项目实例化直接信任已 active 模板；如需防御可在组合根加一道。
6. **必做阶段集合为平台策略**：硬编码在阶段库 `mandatory` 字段（可调），未做成可配置项。

## 6. 交付文件清单

- `src/errors.ts`、`src/stage-library.ts`、`src/template-repository.ts`、`src/merger.ts`、`src/validator.ts`、`src/config-service.ts`、`src/index.ts`
- `tests/helpers.ts`、`tests/stage-library.test.ts`、`tests/merge.test.ts`、`tests/validate.test.ts`、`tests/publish.test.ts`、`tests/config-service.test.ts`
- `package.json`（依赖/脚本增量）、`REPORT.md`
