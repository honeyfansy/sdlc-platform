# 设计 · AI Agent 可选/可配置 + 团队成本归因（v2，已按澄清收敛）

> 状态：**仅设计，未实现**。核心澄清：agent 与 model **绑定为一个「Agent Profile」**（如 `claude-code-deepseek-v4` / `claude-code-opus` / `claude-code-litellm-deepseek-v4`），选 profile 即选定整体（不关心官网/网关、也不分 agent/model）；选择**唯一且无歧义**，不配就用默认（默认页面可见）；token 归属**跟着 profile 配置走**，不再用规则匹配。

## 一页结论

「选 agent」= 从一份**Agent Profile 目录**里选一个名字（该名字 = 执行体 + 模型 + 提供商/网关的原子绑定）。每次执行前按一条**确定的、单值的优先级链**解析出 `profileId`，产出一条不可变决议快照随执行流转、随 TraceEvent 落账；token 按快照里的 `teamId`（= 需求所属团队）归集，不做二次规则匹配。可扩展性体现在：**新增一个 profile = 目录里加一行**；**新增一个选择维度 = 链上加一层（或一个 resolver）**，主干不动。

## 1. Agent Profile（原子配置单元）

- 目录表 `agent_profiles`：`profileId（唯一名）| agentId（执行体）| modelId | 提供商/网关配置 | 标签 | 成本档`。
- 示例（用户口径）：`claude-code-deepseek-v4`、`claude-code-opus`、`claude-code-litellm-deepseek-v4`、`openhands-deepseek-v4-pro`。
- profile 对上层**屏蔽 provider/gateway 差异**：换模型、换网关 = 改这一行的配置，不影响任何选择规则。
- profile 即「选择的最小原子」，不存在 agent 与 model 分离后拼装的歧义。

## 2. 选择链（确定、单值、无歧义，无多命中）

解析 `profileId` 只用一条链，**自上而下取第一个非空值，命中即止**：

| 层 | 来源 | 说明 |
|---|---|---|
| L0 人工选（本次） | 页面手选 | 仅本次生效、不延续、不写回（who/when/why 留痕） |
| L1 需求级 | requirement 上的 `profileId` | 显式、唯一；在需求里配置 |
| L2 团队默认 | team 上的 `defaultProfileId` | 团队级默认 |
| L3 全局默认 | 平台 `defaultProfileId` | 始终存在、页面可见 |

- **无多命中**：每一层是单值，解析就是「找到第一个配了值的层」；天然确定、可解释、可回放。
- 高级扩展（P1，非 MVP）：如需「P0 需求走贵档」这类**精确规则**，也做单值链——条件精确匹配、按固定顺序首个命中即止（仍无歧义）；MVP 先不做，保留扩展位。
- 不配 = 落到 L3 全局默认（页面始终能看到「当前默认是什么」）。

## 3. 决议快照 + 成本归因（跟着配置走，不二次匹配）

- 每次执行产出不可变 **routeDecision**：`{profileId, agentId, modelId, teamId(=requirement.teamId), sourceLayer, resolvedAt}`，随 `StageContext` 注入、随 `TraceEvent` 落账。
- **归因直接取快照字段**：token 按 `teamId` 归到需求所属团队；无需在报表层再用规则反推。未挂团队 → 「未归团队」孤儿桶常驻。
- token 分型（input/output/cache/reasoning）+ 价目版本冻结、写入时就地结算（金额不随后续改价漂移）。
- metrics 新增 `by-team` 端点（照搬现有 `token-cost-by-person` 链），与 by-person 可交叉对账。

## 4. 页面配置面（配置 + 当前生效同屏）

- 一个「Agent 配置」页，分区：
  1. **Profile 目录**：增删改 profile（名字/执行体/模型/网关），即「需要时定制」入口；
  2. **默认链**：全局默认 →（各团队默认）→ 需求级（在需求页直接选，也可批量）；
  3. **人工选（本次）**：运行前临时手选，仅本次。
- 常驻「**当前生效**」展示：某需求/团队/全局当前会用什么 profile + 来自哪层；不配时明确显示「使用全局默认 X」。

## 5. 接线改造（最小面，不动冻结契约）

- TS（编排层）：组合根注入 `resolveProfile(ctx) -> routeDecision`（纯函数、单值链），唯一决策点。
- Python（sidecar）：`get_executor` 工厂放宽为收 `ExecParams`（含 profile 展开后的 agentId/modelId/baseUrl/apiKeyRef）；`main.py run_stage` 透传；env 降级为「全局默认 profile 的兜底数据」。
- 空配置（无任何覆盖）时行为与今天逐字节一致（回滚零成本）。
- 契约零变更：复用 `StageConfig.agent` 或注入字段，不碰冻结 schema（若需新字段再走 contract 生成链）。

## 6. 实施顺序
- **段 A（P0）**：Profile 目录表 + `resolveProfile` 单值链（L0-L3）+ sidecar 透传 + 快照落 TraceEvent；门 = 零配置行为不变、L1/L2/L3 各自命中正确。
- **段 B（P1）**：归因（token 分型 + by-team 报表 + 孤儿桶）；门 = by-team 与 by-person 可对账。
- **段 C（P1-P2）**：UI 配置页（目录 + 默认链 + 人工选 + 当前生效）。
- （可选 P1）精确规则扩展位，仍单值无歧义。

## 待确认
1. profile 命名与目录初始集（例如先建 `claude-code-deepseek-v4`、`claude-code-opus`、`claude-code-litellm-deepseek-v4`、`openhands-deepseek-v4-pro` 四个，还是你直接给清单？）
2. 「需求级 profile」是在**需求页面**上手动选（最简单），还是也允许按团队批量设置默认即可？（推荐：两者都留，需求级优先）
3. 全局默认初始值用哪个 profile？
