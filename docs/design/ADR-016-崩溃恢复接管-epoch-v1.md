# ADR-016 崩溃恢复接管：同一 attempt 内的执行体接力（v1）

状态：P1a/P1b/P1c 已落地（契约 3.9.0）；真实 `kill -9` 验收（验收 #1/#2）按用户要求暂缓
关联：ADR-011（run 级沙箱）、ADR-012 D2/D5（runId、epoch、seq 判活）、ADR-015 P1（预算熔断）

## 一、问题

「崩溃」在这个系统里有三种完全不同的形态，恢复手段也不同。把它们混在一起谈，就会得出「加个重试」这种看似解决、实则加重重复劳动的结论。

| 形态 | 现象 | 谁负责恢复 |
|---|---|---|
| A. 执行体死（OpenHands 容器 / CLI 子进程崩） | 远端 run 没了，侧车请求挂起或报错 | 侧车 + 编排层 |
| B. 宿主进程死（Temporal worker 被 OOM kill、节点重启） | activity 租约到期，Temporal 重新投递 | Temporal + 编排层 |
| C. Temporal 自身故障 | 服务不可用 | Temporal（事件历史 replay），平台无需额外设计 |

C 不需要我们做什么——workflow 是确定性的，replay 天然恢复。真正要设计的是 A 和 B：**同一个阶段、同一个 attempt，被第二个执行体接手把活干完**。

现有能力只覆盖到「失败后重来一次」：`proxyActivities` 最多重试 3 次，仍失败就落 `failed`（`ACTIVITY_ERROR`），等人点重试。问题是重试是**盲的**——新一轮从零开始，不认上一轮的现场，重复劳动、重复产物、重复提交。

## 二、现状盘点（代码事实）

| 事实 | 位置 | 对恢复的含义 |
|---|---|---|
| workspace 按 `runId` 隔离，`runId = projectId+stageId+attempt` 派生 | `sidecar/app/run_registry.py`、`http_agent_executor.py` | 同一 attempt 重跑**天然落在同一目录**，现场还在，不需要迁移 |
| `_runs/<runId>.json` 已有 run 索引 | 同上 | 有地方挂「第几代执行体、现场快照」，不用新建存储 |
| `TraceEvent.epoch` 字段自 3.3.0 存在，**代码零引用** | `contracts/schemas/trace-event.schema.json` | 契约先留了位，语义未落地 |
| `assessLiveness` 按 `seq` 停滞判死（默认 120s） | `observability/liveness.ts` | 判活口径已有，可直接复用，不必另建心跳协议 |
| activity 内只发 `heartbeat` **观测事件**，没调 Temporal `activityContext.heartbeat()` | `worker/activities.ts` | B 形态下 worker 崩溃，要等 activity 超时（默认 30 分钟）才被发现——这是当前最大的恢复延迟 |
| 侧车执行体：OpenHands 用 conversation，可复用 id；CLI 类无会话续跑能力 | `openhands_executor.py`、`cli_runner_executor.py` | 会话接管分两档：能 resume 与只能冷启动 |
| 失败落态后 `retryStage` 开新 attempt（`seq+1`） | `worker/workflow-logic.ts` | 新 attempt 会把「机器抖动」记成「人工重做」，污染失败率 |

## 三、决策

### D1 接管单位是 attempt，`epoch + 1`，不新开 `seq`

一次 attempt = 一次「把这件事做成」的目标。换执行体是手段变化，不是目标变化。因此：

- `attempt.seq` 不变，`epoch` 从 0 递增；
- 失败率、重做次数、回退计数都按 attempt 统计，接管不额外计一次失败；
- 人点「重试」仍然开新 attempt——那是人的判断，与机器抖动要分开。

### D2 判死用两条独立信号，不用墙钟

1. **Temporal activity heartbeat**：侧车执行期间每 30s 调一次 `activityContext.heartbeat()`。worker 崩溃后服务端按 heartbeat 超时（建议 90s）立刻重投，而不是等 30 分钟 activity 超时。这是当前最直接的收益。
2. **侧车 `seq` 停滞**：`assessLiveness` 已有，120s 无 `seq` 推进判 `stalled`，用于发现「activity 还活着但执行体已经卡死」。

不采用「跑了多久就算死」：长任务正常推进会被误杀，而且无法区分「等 LLM」和「进程已死」。

### D3 现场复用：同 runId 同目录，不清理、不迁移

接管不清理 workspace。半成品文件是现场的一部分，清掉等于把上一代的劳动成果扔了。接管方要做的是**判断哪些已完成**，而不是重建一个干净环境。

### D4 接管前先落一份现场快照

`_runs/<runId>.json` 增加 `epochs[]`：

```json
{ "epoch": 1, "startedAt": "...", "endedAt": "...", "reason": "activity-heartbeat-timeout",
  "manifest": { "files": 37, "bytes": 1048576, "gitDirty": true, "headCommit": "abc1234" } }
```

用途有三个：事后回答「接管时现场是什么样」；检测「这一代到底推进了什么」（manifest 没变 = 白接管一次）；给「已完成清单」提供事实基础。

### D5 会话交接分两档，冷启动必须带「已完成清单」

- **能 resume**（OpenHands conversation 仍在）：复用 conversation id，直接喂「继续」。
- **不能 resume**（CLI 类执行体、容器已销毁）：冷启动，但 prompt 里必须带上从 workspace **实测**生成的清单：

```
【已完成（不要重做）】
- src/foo.ts（1204 bytes, mtime 12:03）
- docs/design/x.md（...）
【未完成线索】
- 上次执行在 12:07 中止，最后一条 trace：step/tool-call ...
```

清单从文件系统实测生成，不信 trace 自述——trace 说的「已完成」可能是写到一半。

### D6 副作用幂等：分三级，只承诺前两级

| 副作用 | 接管时怎么处理 | 承诺级别 |
|---|---|---|
| 文件写入 | 保留现场 + 清单约束增量 | 保证不重复（同路径覆盖写） |
| git commit | 提交信息带 `runId`；接管前 `git log --grep=<runId>` 判重，已提交则跳过 | 保证不重复提交 |
| 外部副作用（调接口、发消息、建单） | 平台无法保证；要求业务侧用幂等键 | **不承诺**，明确写在文档里 |

第三级不承诺是有意的：任何「我们帮你保证外部调用只发生一次」的说法，在分布式下都是假的。能做的是把风险暴露出来，让团队自己给这类动作加业务幂等键。

### D7 接管有上限，且要看预算

- `maxTakeovers`（默认 1）：超过直接 `failed`，`failure.reason` 写明「已接管 N 次仍失败」，不再无限接力——否则一个必然崩的任务会把集群变成绞肉机。
- 接管前检查 `tokensSpent > tokenBudget`：预算已耗尽就别接管，直接按 `BUDGET_EXCEEDED` 收口。这条与 ADR-015 P1 直接联动。

### D8 接管必须可见

每次接管产生 `lifecycle` 事件 `status='takeover'`，带 `epoch`；`pipeline.json` 的 attempt 上标 `epoch`。人要能一眼看出「这一次执行被接管过一次，第 2 代完成」。

静默接管比不接管更危险：出了问题没人知道该系统已经自动换过一次执行体。

### D9 明确不做

- **指令级断点续跑**：LLM 会话内部的执行位置无法可靠恢复，不做「从中断的那一行继续」这种承诺。
- **跨机器 workspace 迁移**：run 级目录在本地盘，接管只发生在同机；跨机需要共享存储，那是另一个决策。
- **自动修复产物**：接管只负责重跑与增量，不猜测「这个半成品能不能用」。产物能否入库由门禁 L1 结构校验判定。

## 四、契约与接缝影响

| 项 | 变更 | 版本 |
|---|---|---|
| `StageContext.epoch` | 可选整数（`>=0`，缺省 0），本次执行的执行体代数 | 3.9.0（可选字段，compatible） |
| `StageAttempt.epoch` | 可选整数，本轮最后一次执行的代数（便于看板直接读） | 3.9.0 |
| `TraceEvent.epoch` | 已有字段，本次真正启用 | 无变更 |
| `PipelineWorkflowInput.maxTakeovers` | 内部入参（非契约） | — |
| `contracts-internal` | `StageExecutor` 无需改动；`ToolExecutor.executeStage` 的 ctx 里带 epoch 即可 | — |

## 五、落地分片

### P1a 编排层接管循环（已落地，契约 3.9.0）

1. `activities.ts`：执行期间每 30s `activityContext.heartbeat({stageId, epoch})`（真心跳，替换原来的「只发事件」）。
2. `workflow-activity-proxy-options.ts`：`heartbeatTimeout: '90 seconds'`。与 30s 上报配套，连丢两次才判死。
3. `workflows.ts`：activity 抛错后，若「错误可接管 × 未超 `maxTakeovers` × 预算未耗尽」→ `epoch+1` 重投同一 activity（同一 attempt），失败计数不增；否则落 `failed`。
4. 测试：`workflow-takeover.test.ts` 4 条（接管成功 / 关闭接管 / 配置错误不接管 / 接管后仍死）、`takeover-rules.test.ts` 5 条（判型 + 心跳参数约束）。

落地时与设计稿的三处偏差，均已在代码注释里说明：

- **判型口径**：`isTakeoverEligible` 只把 `SidecarConfigError` / `SidecarProtocolError` 判为不可接管，其余（heartbeat 超时、容器消失、5xx、网络）一律可接管。无法判型时偏向接管——多救一次比误记一次人工返工便宜。
- **预算检查是防御性的**：阶段级结算下，超预算会在主循环先 abort，接管分支走不到；等 P2 有运行中进度流后才真正生效。
- **接管留痕落在数据面**：`attempt.epoch` 已写（replay 后仍在），`lifecycle` 事件要等 P1c 有事件出口——当前 workflow 侧没有事件发射通道。
- **epoch 语义**：`Attempt.epoch` = 最后一代的代号 = 接管次数（0=首跑，1=接管过 1 次），与 `StageContext.epoch` 同源。

这一步不需要侧车改动，靠「同 runId 同目录」就能复用现场。

### P1b 侧车感知 epoch 与「已完成清单」（已落地）

1. `_runs/<runId>.json`：`register_run` 合并写 `epochs[]`（同一 epoch 重复登记覆盖不增条），`record_manifest` 写 `manifest`（接管时刻的实测快照）。
2. `snapshot_manifest` 从文件系统实测（跳过 `.git` / `node_modules` / `__pycache__` 等噪声目录，按路径排序，上限 200 条）。
3. `_takeover_resume_block`：`epoch>0` 时生成「【接管续做（ADR-016）】」段，插在沙箱约束之后、系统约束之前——系统约束仍恒为最后一段（ADR-014 D2 不被接管打断）。清单是系统注入，团队不可改。
4. 现场保护：`_ensure_workspace(resume=True)` 在接管代（epoch>0，目录非空）跳过 clone / checkout，只保证可写——任何「恢复干净基线」的动作都会毁掉现场；`_ensure_sandbox(preserve=True)` 接管的沙箱不清空。
5. git 去重：commit message 追加 `DLC-Run-Id: <runId>` trailer，`find_run_commits` 按 runId 查历史；补推：无新变更、远端无分支、但本地已有本 run 的提交（上一代 commit 后 push 前崩溃）→ 补推 HEAD，不再误报 `GIT_NO_CHANGES`。
6. 测试：`tests/test_takeover_resume.py` 9 条（epochs 累积/去重、实测 manifest、prompt 注入、现场不清、trailer、接管补推）。

未做 / 边界：OpenHands conversation 的会话级复用未碰——接管方按「冷启动」处理（以 workspace 现场 + 实测清单为准）；执行体侧「能 resume 的续聊」不在 P1b 范围。

### P1c 可见性与统计口径（已落地）

1. **接管事件进 trace 实时流**：`activities.ts` 的 `emit` 统一从 `ctx` 透传 `projectId / runId / attempt / epoch`（`epoch` 缺省写 0）；`executeStageActivity` 入口当 `ctx.epoch > 0` 时发 `lifecycle` 事件 `status='takeover'`，带 `epoch`。workflow sandbox 没有事件出口，事件时间戳 = 接管代到达 activity 的时刻（与接管决定之间隔着一次 activity 调度，属可接受偏差）。
2. **失败率按 epoch 分两栏**：`observability/metrics.ts` 新增 `aggregateEpochOutcomes(events) → { firstRun, takeover }`，每栏 `{ total, done, blocked, failed, failureRate }`。口径：只数 `stage-end` 事件（一次执行的终态样本），`epoch>0` 归 takeover 栏，`epoch` 缺省/0 归 firstRun 栏（兼容旧事件）；`failureRate = failed / total`（保留 3 位小数，除零 → 0），GATE_BLOCKED 计入 blocked 不进失败率分子。
   - 消费点：`buildMetricsSummary` 新增 `epochOutcomes` 字段；新增 `GET /api/v1/metrics/epoch-outcomes` 单独取这一栏。
3. 测试：`observability/tests/metrics.test.ts` 新增 4 条（空/分栏+非终态不数/缺 epoch 归首跑/summary 携带）；`worker/tests/workflow-takeover.test.ts` 补断言（接管代恰一条 `lifecycle/takeover`，首跑不发，`runId/attempt/epoch` 透传，`stage-end` 带 epoch）。

未做 / 边界：

- **质量档案（`quality-archive` / `ArtifactQualityEntry`）未加 `epoch`**：该路径只有 orc-flow 内存引擎写，Temporal worker 路径本来就不写质量档案；P1c 的统计口径落在观测事件流（两条引擎路径的 `stage-end` 事件都覆盖）。
- **取消码排除失败率**（ADR-015 遗留）未在本片落：本栏数据源 `stage-end` 不在取消时发射，取消不会被计成失败；`quality-archive` 里按 `USER_CANCELED / BUDGET_EXCEEDED / SCALE_IN_INTERRUPTED / PIPELINE_ABORTED` 排除失败率仍是待办。
- `lifecycle/takeover` 只发一条（接管代开始），没有配对的结束事件；「接管后仍失败」可从 `stage-end (FAILED)` + 上一段 reason 读取。
- P2 的「阶段内进度流 / 实时 UI」仍未做：当前是事件进了 JSONL 流，可视化还只有 metrics 聚合端点。

## 六、验收

1. `kill -9` worker 进程，activity 在 90s 内被重投，run 在同一 workspace 继续并 `done`；attempt 1 条，`epoch=1`，`_runs` 有两条 epoch 记录。
2. 杀掉执行体容器（OpenHands 会话丢失），接管冷启动，prompt 含实测清单，最终产物与「不崩溃直接跑完」一致。
3. 连续崩 2 次、`maxTakeovers=1` → `failed`，reason 明确写「已接管 1 次仍失败」。
4. 预算已耗尽时崩溃 → 不接管，直接 `BUDGET_EXCEEDED`。

## 七、风险

| 风险 | 缓解 |
|---|---|
| 清单不完整 → 重复劳动或漏项 | 清单从文件系统实测；漏项由门禁 L1 结构校验兜底（产物不完整过不了） |
| 半成品被后续阶段当完整产物 | 产物落库前 L1 校验结构；接管不清场但也不信任现场 |
| 接管放大故障（必然崩的任务反复接力） | `maxTakeovers` 默认 1 + 预算检查 |
| 冷启动重复产生外部副作用 | 明确不承诺，要求业务幂等键；文档与接入清单里写死 |

## 八、决策记录

- 接管开新 attempt 还是同 attempt 加 epoch → **同 attempt，epoch+1**：机器抖动不该被记成人工重做。
- 判死用墙钟还是进展 → **进展**（Temporal heartbeat + seq 停滞）。
- 接管是否清 workspace → **不清**：半成品是现场，清掉等于扔劳动成果。
- 外部副作用是否保证恰好一次 → **不承诺**，只做文件与 git 两级。