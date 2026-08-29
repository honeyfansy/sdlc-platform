# @dlc/orc-human — M-ORC-03 人工把关编排（P4）实现报告

> 实现人：P4 subagent（M-ORC-03）｜基线：`d8e21af`（S0.5 接缝冻结）
> 实现文件：`src/index.ts`（HITLOrchestratorImpl）、`src/pure.ts`（纯函数）、`src/registry.ts`（挂起登记簿）、`src/__tests__/`（vitest）

## 1. 实现了什么

| 能力 | 落点 | 说明 |
|---|---|---|
| **requestHumanGate**（接缝 I-12） | `HITLOrchestratorImpl.requestHumanGate` | 登记人工把关挂起请求（内存 `HumanGatePendingRegistry`，幂等：同 key 已挂起不重复登记/发事件）+ 经注入的 `Observability.emit` 发 human-gate TraceEvent（type=human-gate / status=pending / channel=orchestration / span 树兜底挂 trace 根）。**不写 StageState（AT-3）** |
| **HumanGateRequest 构建** | `buildHumanGateRequest(projectId, stageId, artifactId, humanGateConfig, reason?)` | 从 `StageConfig.humanGate` 派生：**blocking 默认按节点语义**——`test-case-review` → true（阻断式打回循环，§2.1a 例外）；`dev-verify`/`doc-archive`/未知 → false（宽松仅标记，F-503）；配置显式 `blocking` 覆盖默认。reviewerRoles / timeoutPolicy 透传；timeoutPolicy 缺省 → `{ after: 24h, action: 'escalate' }`（最保守：升级不自动放行/阻断） |
| **决策命令封装（命令模式）** | `interpretDecision({ request, decision, traceId })` | approve → action=approve、loopback=false（放行）；reject / request-changes → action 对应、loopback=true（打回循环）。产出 `CommandEnvelope`（**requestId = 内容哈希 sha256(projectId\|stageId\|action\|reviewer\|comment)[:32]，不含 timestamp，幂等**；AT-5 `assertRequestId` 运行时断言）+ 决策解释文本。**真正的状态转移由 orc-flow 的 `FlowEngine.submitDecision` 执行，本包只出命令/解释（AT-3）** |
| **超时策略评估（纯函数）** | `evaluateTimeout(policy, nowMs)` | 未到阈值 → null；达到阈值（nowMs ≥ after）→ `escalate` / `auto-pass` / `auto-block` 三选一。纯函数，供 orc-flow 调用 |
| **拒绝信息持久化** | `persistDecisionFeedback` | reject / request-changes 的 comment 沉淀（F-607 反馈即数据）经注入的 `ArtifactStore.put` 写 `{artifactId}__human-feedback` 产物（sha256 checksum 幂等覆盖写）；approve 不落库 |
| **挂起登记簿（MVP）** | `HumanGatePendingRegistry` | `enqueue`（幂等）/ `list`（FIFO）/ `peek`（最早未决）/ `get` / `getByRequest` / `resolve` / `pendingCount` / `total` / `clear` |

## 2. 接口一致性

- `class HITLOrchestratorImpl implements HITLOrchestrator` 显式标注，TS 结构检查通过（`tsc` 编译验证）。
- 接缝冻结签名**零改动**：`requestHumanGate(req: HumanGateRequest): Promise<void>` 原样实现；其余能力（buildHumanGateRequest / interpretDecision / evaluateTimeout / 登记簿访问 / persistDecisionFeedback）为**包内增强 API**（类方法 + 模块导出），不增删改接缝。
- 依赖注入（组合模型）：构造器注入 `ArtifactStore` + `Observability`（`@dlc/contracts-internal` 纯类型），另注入可选 `clock` / `idFactory` 保证单测确定性；单测用内存 mock，不起真实 Temporal/DB/Langfuse。
- 依赖边界（AT-1）：只 import `@dlc/contracts` + `@dlc/contracts-internal`；**未 import orc-config / 任何其他 orc-\* 包**（eslint `dlc/no-cross-package-imports` 通过）。

## 3. 单测覆盖（42 个用例，vitest 全绿）

- `registry.test.ts`（9）：enqueue 幂等 / FIFO list / peek 跳过已决 / get / resolve / clear / key 组成。
- `pure.test.ts`（22）：blocking 节点语义默认（test-case-review=true、dev-verify=false、doc-archive=false、未知=false、配置覆盖）；reviewerRoles 透传/缺省；timeoutPolicy 透传/缺省默认；reason 缺省默认；interpretDecision approve/reject/request-changes 三分支（action/loopback/解释含"放行"/"打回"）；信封字段完整；**requestId 幂等**（同内容不同 timestamp → 同 id；内容变化 → 变）；evaluateTimeout 三态（escalate/auto-pass/auto-block）+ 未到阈值 null + after=0 边界。
- `hitl-orchestrator.test.ts`（11）：requestHumanGate 登记 + 事件字段（固定 clock/idFactory 断言）；幂等去重；多 key 各自登记发事件；resolvePending；persistDecisionFeedback reject/request-changes 落库、approve 不落库；类方法委托纯函数。

## 4. 遗留 TODO / 接缝问题（`// TODO(seams)`，待集成阶段主 agent 裁决）

1. **`HumanGateRequest` 无 traceId/parentSpanId**（seams.ts）：human-gate 事件只能以自生成的 trace 根 id 兜底（span 树挂不到 stage span 下，契约#5）。建议 seam 增加 traceId（或调用方注入 span 上下文）。已在 `src/index.ts` 标注。
2. **`timeoutPolicy.after` 单位语义未注明**（seams.ts）：本实现定案为**相对时长（ms）+ 调用方传流逝值**（`evaluateTimeout(policy, Date.now()-createdAt)`）；若产品语义为"绝对截止"，需 seam 补充 createdAt 字段。已在 `src/pure.ts` 标注。
3. **`HumanGateRequest.artifactId` 仅字符串无版本/类型**：打回反馈产物的血缘 `based_on` 无法填版本（当前 `{}`）；集成阶段应由调用方传入被审 `ArtifactRef` 或扩展 seam。已在 `src/index.ts` 标注。

## 5. 发现的问题

- **请求侧幂等 vs 事件语义**：`requestHumanGate` 同 key 重复调用直接返回（不发重复事件）。若 orc-flow 侧 Activity 为 at-least-once 重试，此语义可防堆积；如需"每次尝试都留痕"，需在集成阶段权衡（当前选择幂等，防重复事件噪音）。
- **`after=0` 恒超时**：与 schema `minimum: 0` 一致，属合法边界（配置方应避免）。
- **根仓库 build/lint 现状**：P1（orc-flow `default-template.ts` 缺 `waitFor`）与 P5（orc-artifact 未用变量）的在途改动导致根 `pnpm build` / `pnpm lint` 变红——**与本次 orc-human 改动无关**（本包 build/lint/test 三绿；共享文件仅 `pnpm-lock.yaml` 增加 orc-human 的 `@dlc/contracts-internal` 与 `@types/node` 依赖声明）。

## 6. 验证命令

```bash
pnpm --dir packages/orc-human test   # 42 passed
pnpm --dir packages/orc-human lint   # 0 errors
pnpm --dir packages/orc-human build  # tsc 通过，dist 产出 index/pure/registry
```
