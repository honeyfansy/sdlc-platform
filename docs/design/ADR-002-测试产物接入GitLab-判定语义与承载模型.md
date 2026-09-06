# ADR-002 — 测试产物接入 GitLab：判定语义与承载模型

- **状态**：Accepted（已接受）
- **日期**：2026-09-06
- **决策主体**：ai-dlc-l2 项目组 + 测试团队（team-brainstorming 工作坊产出）
- **决策方式**：多人 Agent 并行头脑风暴（发散/批判/整合/实干 4 角色 × 5 阶段）+ 用户逐项拍板
- **关联文档**：`git-ref.schema.json`、`artifact-ref.schema.json`、`stage-result.schema.json`、`packages/orc-flow/src/default-template.ts`、`human-gate-config.schema.json`、`SK04-用例粒度档位设计-v1.md`

---

## 一、背景（Context）

产物设计中，**开发阶段（develop）产物已接入 git(GitLab)**：产物 = 代码仓库分支 + commit 引用（`git-ref` schema，Claim Check：状态只存引用、内容在 GitLab）。**测试阶段目前不接 git**。

测试团队反馈：测试阶段也可能产出**测试代码**——特指**自动化/E2E 测试工程**（API/UI 自动化、pytest/Playwright 类工程），需要 GitLab 管理。

核心问题：**由 test-strategy 还是 test-case 阶段决定"该测试是否有代码、是否接 git"？**

### 领域事实（已核实）

- 流程默认模板阶段序：`prepare → requirement → architecture → test-strategy → test-case → develop → code-review → test → document`
- 依赖：test-strategy 仅依赖 requirement；test-case 依赖 requirement+architecture(+可选 test-strategy)；test 执行依赖 code-review+test-case
- `git-ref.schema.json` 描述原文已写「代码产物引用（**develop/test 等**代码阶段产物 = GitLab 分支+commit）」——但模板里 `test` 是**执行阶段**、产码在 test-case，措辞有歧义
- artifact-ref type 枚举：`req-doc / arch-doc / code / test-case / test-strategy / doc`
- 现有模型：git 产物路径为 `artifacts=[] + gitRef`，gitRef 落 stage state、**不进产物库**；artifact_meta 无 git_ref 列

## 二、决策（Decision）

### D1 判定语义：两拍确认（非 test-strategy 或 test-case 单点拍板）

| 拍 | 阶段 | 动作 | 是否绑定 git |
|---|---|---|---|
| 第一拍（粗筛） | **test-strategy** | 声明 `testCodeIntent`（`none | automation`），供排程/建仓/评审上游可见 | 否（不产生仓库义务） |
| 第二拍（绑定） | **test-case** | 产出时最终确认：intent=automation → 该 stage-result 挂 gitRef（唯一绑定点，不可逆） | 是 |

- **意图字段缺省语义**：缺省 = `none`（不产码不接 git）→ 存量/旧 run 零破坏
- **防翻转规则**：B 绑定后下游（code-review/test/document）不得静默降级回非 git；执行期才产码（反向升格）一律走 C 例外通道显式留痕

### D2 异常通道（C 例外）：执行期回填

test-strategy/test-case 未声明、test 执行期才产码 → 走例外补审通道显式留痕，不作常规主路径。

### D3 承载模型：C3 泛化现有 gitRef（非新枚举、非下沉）

- **采用 C3**：stage-result 可选 `gitRef` 泛化——把语义从"develop 专属"泛化为"任意产码阶段可选携带"（字段结构零变更，仅措辞修正）
- **否决 C1**（复用 code 类型：结构矛盾）、**否决 C2**（新增 test-code 枚举：纯成本无承载物）
- **C4**（gitRef 下沉 artifact 层）记为 **deferred 演进方向**，当前不实施

### D4 仓库拓扑：独立测试仓（按需建仓）

- 测试代码进**独立测试仓**（与被测产品仓分离）
- **按需建仓**：test-case 判定 automation、侧车 push 时仓不存在则幂等建仓/复用（建仓生命周期不进流程建模，为 GitLab 侧管理）
- gitRef.repo 本就是配置串 → 契约面不新增，重心在运行侧参数化（repo/凭据/robot 分支前缀）

### D5 评审：双层分离

- **测试代码**：GitLab **MR 带外人工 review**（不进 code-review 门禁；code-review gate 语义保持"被测产品代码放行"）
- **测试用例**：启用流程内 `test-case-review` human-gate（阻断式，用例评审留证）

### D6 追溯门槛：看板可点链接（最小可用）

- 看板 gitRef 卡片渲染键由 `stage==='develop'` 改为 **"有无 gitRef"**
- artifact_meta **不加列**（维持 gitRef 不进产物库）；查询级追溯待 state 表可查性核实后再定

## 三、备选方案与否决理由

| 备选 | 结论 | 否决理由 |
|---|---|---|
| 判定点=test-strategy 单点 | 否决 | 聚合文档粒度错位（判不到单用例）；信息最不完备时强迫决策；声明-落地间隙最长、翻转概率最高 |
| 判定点=test-case 单点不可逆 | 否决（作为唯一绑定点保留） | 失去上游排程可见性；执行期产码无法表达 |
| 判定点=执行期回填为主 | 否决 | 追认非判定；依赖图不支持 test 回头送审（与 code-review 互斥）；git 承接既成事实（初始提交巨大无历史） |
| 测试代码并入 code-review | 否决 | gate 双谓词耦合（业务/测试所有者不同）；驳回打回须按产物分叉；跨团队同步热点 |
| 复用 `code` 类型 | 否决 | code 型产物按现设计不产生 artifact 行（git 不进产物库）；伪造 uri/checksum 破坏 claim-check 不变量 |
| 新增 `test-code` 枚举 | 否决 | git 产物不产生 artifact 行，新枚举无承载对象；付全链路重生成账单买不到承载 |
| gitRef 下沉 artifact 层（C4） | Deferred | 为"按 artifact 版本链查询 git 产物"付提前税；当前需求（看板可点）不要求 |
| 项目固定测试仓 | 否决 | 用户拍板按需建仓（生命周期不进流程建模） |
| 测试代码汇入 code-review（无条件） | 否决 | 见上 gate 耦合 |
| test-case 条件依赖 develop | 否决 | E2E 测试代码依赖架构文档+现有系统（既有入参/接口），不依赖 develop 产物；维持模板现状（test-case 与 develop 并行） |

## 四、理由（决策依据）

1. **判定信息与契约质量跷跷板**：越早拍板信息越差、越晚越接近追认。两拍结构让粗筛（排程价值）与绑定（信息完备）各得其所，而非在单点损失一端。
2. **C3 泛化成本最低且与 develop 同构**：schema 措辞级改动、DB 零迁移、不破坏"gitRef 不进产物库"既定不变量；test-case 侧车复用 develop git 侧车基础设施。
3. **独立测试仓 + 按需建仓**：测试代码与被测代码生命周期/评审/权限分离；gitRef.repo 配置串天然可参数化。
4. **人工 review 不进 code-review**：保持承重 gate 单谓词语义；测试侧人工评审契合"阶段间人工验证"文化。
5. **E2E 不依赖 develop**：测试代码编写依据架构设计文档与现有系统契约（既有入参/接口），模板依赖无需改动。

## 五、后果（Consequences）

### 正面影响（Positive）

- 原议题"test-strategy 还是 test-case"消解为两拍决策链，规则单一。
- 测试代码（自动化工程）有了版本化管理，可追溯、可复用、可进 CI。
- develop 的 git 语义（侧车/回查/MR）对测试代码对称复用，无双轨制。
- 存量 pipeline 零破坏（intent 缺省=none、gitRef 维持 optional）。

### 代价 / 需跟进（Negative / Trade-offs）

- **执行体（侧车）是工作量重心**：git 侧车参数化（repo/凭据/分支前缀两套配置）+ test-case 判定承载；独立测试仓需第二组凭据（不可复用产品仓凭据，运维易踩坑）。
- **看板渲染键需核实修正**：现"按 stage==='develop'"判断 gitRef 卡片为推测，需先核实再改。
- **措辞修正前置**：git-ref.schema description 的"test"歧义（执行阶段 vs 测试代码）必须先改准，否则侧车接线挂错阶段。
- snapshot 3.2.0 重生成 + fixtures + TS/pydantic 生成物须**与 schema 改动同一次提交**（避免双生成）。
- 人工 review（MR 带外）的独立性依赖测试侧自律；流程内仅 test-case 用例评审留证。

## 六、实施行动项（编号即顺序）

| # | 动作 | 产出物/文件 | 依赖 | 优先级 | 负责人 |
|---|---|---|---|---|---|
| 1-5 | 决策门（本次已全部拍板 ✅） | ADR-002 + 决策记录 | — | — | 用户/架构 |
| 6 | git-ref.schema description 修正（消歧义 + 独立测试仓语义）；stage-result 加 `testCodeIntent` 意图字段（一次改完，勿分批） | `packages/contracts/src/schemas/git-ref.schema.json`、`stage-result.schema.json`（或新 schema） | 1,2 | P0 | 架构 |
| 7 | 快照 3.2.0 重生成 + fixtures + TS/pydantic 生成物同步提交 | `snapshots/3.2.0/`、fixtures、dist | 6 | P0 | 架构 |
| 8 | 模板：启用 test-case 的 `test-case-review` human-gate（阻断式；若枚举语义已含代码评审则与 MR 带外二选一，架构核实）；code-review waitFor 不动 | `default-template.ts` + human-gate 配置 | 6 | P0 | 架构 |
| 9 | 按需建仓参数模型：repo/robot 分支/凭据组（独立密钥，不可复用产品仓凭据）+ 侧车"仓不存在即建"最小动作 | 部署/密钥配置 + 侧车配置结构 | 6 | 高 | 平台 |
| 10 | webUrl 推导基址配置化（测试仓所在 GitLab 实例/组） | 前端/看板配置 | 9 | 高 | 平台 |
| 11 | test-strategy 侧车：产出 `testCodeIntent`（粗筛）随 stage 落态 | sk04 executor + fixtures | 6 | 高 | test |
| 12 | test-case 侧车：读上游 intent → automation 则走参数化 git 侧车 push 测试仓 → 回填 gitRef + MR URL | orc-flow 侧车 + 落态验证 | 6,9 | 高 | dev |
| 13 | git 侧车参数化：clone→push→rev-parse 组件化（先盘点 develop 现实现可复用度——开发自查，非决策项） | 侧车组件 | 9 | 高 | dev |
| 14 | 看板渲染键：`stage==='develop'` → "有无 gitRef"（先核实现实现） | 看板 gitRef 卡片组件 | 12 | 中 | 前端 |
| 15 | 核实 pipeline state 表 gitRef 可查性 → 收口追溯决策（可查则零迁移，不可查则暂缓，不加 artifact_meta 列） | 核实记录 | — | 中 | 平台 |
| 16 | 登记开放项 backlog（意图字段框架粒度扩展等） | docs/design 开放项清单 | — | 低 | 架构 |

## 七、开放问题（已收口，无阻塞项）

| 原开放项 | 结论 |
|---|---|
| 按需建仓生命周期（谁建/命名/清理） | **关闭**：push 时幂等建仓，不进流程建模 |
| 写码点位置 | **关闭**：= test-case 产出期 |
| test-case-review human-gate | **启用**（行动 8） |
| E2E 是否条件依赖 develop | **关闭**：不依赖 develop，default-template 不改 |
| git 侧车可复用度 | **关闭**：降为行动 13 开发自查 |
