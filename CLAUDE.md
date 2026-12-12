> 本机环境事实、工具链真实路径、契约改动纪律见 **`AGENTS.md`**（与本文件同级），动手前先读。

# sdlc-platform — Agentic DLC Level 2 平台仓库

本仓库是 **Agentic DLC Level 2（Phase-Level AI Integration）** 的实现载体：把 AI 集成到 ALM、DevOps、QA 等工具链的多个 SDLC 阶段。阶段内部自动化，阶段间由人工缝合。

## Level 2 的核心转变

| 维度 | Level 1（Copilot） | Level 2（Phase-Level） |
|------|-------------------|----------------------|
| 人的角色 | Doer（执行者） | Decision-Maker / Validator（决策者/验证者） |
| AI 参与度 | 局部 | 40-60% 工作流 |
| 关键指标 | 代码补全效率 | **Traceability（可追溯性）** |
| 阶段衔接 | 人工传递 | 人工验证 + AI 产出流转 |

### Level 2 各阶段能力

| 阶段 | AI 能力 |
|------|---------|
| **Preparation/Scoping** | 起草 Backlog、假设清单、风险登记 |
| **Requirements** | 将业务简报转为结构化需求；检测矛盾 |
| **Architecture & Design** | 架构建议与 Trade-off 分析 |
| **Development** | 集成 Code Review 的预检（风格/安全/逻辑） |
| **Testing** | 全量测试套件集成到 ALM/QA 工具 |
| **CI/CD** | 流水线诊断与故障修复 |
| **Documentation** | 自动填充 ADR 与技术规格 |

### Level 2 的核心矛盾

- **"局部缓解"（Partial Relief）**：需求和测试工件在本地阶段改善，但阶段间仍由人工衔接，局部收益可能在边界上消散
- **关键观察指标**：**Traceability 完整性** — 如果返工和缺陷泄漏没有下降，说明只是转移了瓶颈而非真正提升了吞吐

### Exit Criteria

- AI 生成的工件被**常规用作主要起点**
- 可测量的**缺陷泄漏减少**
- 大多数 SDLC 阶段有实质性的 AI 参与
- 阶段间**仍由人工缝合**（这是与 Level 3 的区别）

---

## 本项目设计

### 五阶段 SDLC 流程

```
Requirements → Architecture → Development → Testing → Documentation
```

每个阶段对应一个 Sub-Skill，由 Orchestration Layer 编排调度。

### Sub-Skill 划分

| 编号 | Skill | 阶段 | 负责人 |
|------|-------|------|--------|
| SK-01 | Requirements Skill | 用户故事→结构化需求/矛盾检测/验收标准 | 待定 |
| SK-02 | Architecture Skill | 方案设计/ADR/数据模型/Trade-off | 张维新 |
| SK-03 | Development Skill | 代码生成/PR预检/风格/安全/逻辑 | 何仕仟 |
| SK-04 | Testing Skill | 测试用例生成/测试数据/覆盖率门禁 | 邓伟文 |
| SK-05 | Documentation Skill | ADR自动填充/技术规格/用户指南 | 待定 |
| SK-06 | 编排层（Orchestration） | 5阶段编排/产物流转/子Skill调度/断点续跑 | 李国鸿 |
| SK-07 | 监控层（Monitor） | 指标采集/异常检测/优化建议 | 李国鸿 |

### 编排层核心契约

| # | 契约 | 说明 |
|---|------|------|
| 1 | `.status` 文件 | `exit_code (int) + last_log_line (string)` |
| 2 | `pipeline.json` | Dashboard 与编排层的数据契约 |
| 3 | Decision Record | `[阶段] 决策内容 \| 备选方案 \| 理由` |
| 4 | StageHandler 接口 | `execute(context, stageConfig) → StatusFile` |
| 5 | 产物元信息头 | 每文件前 3 行：type / stage / generated_at |
| 6 | Dashboard 数据协议 | HTML 读取 pipeline.json + .status |

### 三层质量门禁（Gate）

- **L1 脚本**：JSON Schema 检查
- **L2 规则引擎**：OPA/grep 实时规则
- **L3 LLM 标志**（V2）：标记风险不阻断

### BHS（Behavior Health Score）— 行为健康分

0-100 的本地计算指标，衡量 Agent 单次执行行为质量：

```
BHS = 100 - (Rf × 15 + Rb × 20 + Rh × 30 + S × 5 + T × 2)
```

| 扣分项 | 含义 | 扣分 |
|--------|------|:----:|
| Rf — 语义回退 | 同一语义问题多次切换方案 | -15 |
| Rb — 实现回退 | 写了实现又删掉重来 | -20 |
| Rh — 幻觉回退 | 引用不存在的 API/配置/路径 | -30 |
| S — 冗余步数 | 实际步数超出预估 | -5/步 |
| T — Token 异常消耗 | 显著高于同类基线 | -2/单位 |

---

## 架构图（概念）

```
┌─────────────────────────────────────────────────────┐
│                 AI Integration Layer                  │
│  ┌──────────┐ ┌──────────┐ ┌──────────────────────┐ │
│  │ Phase    │ │ Pipeline │ │ Quality              │ │
│  │ Runner   │ │ JSON     │ │ Monitor (BHS/Gate)   │ │
│  └──────────┘ └──────────┘ └──────────────────────┘ │
├─────────────────────────────────────────────────────┤
│  ┌──────────┐ ┌──────────┐ ┌──────────┐            │
│  │ Req Skill │ │ Arch Skill│ │ Dev Skill │  ...      │
│  └──────────┘ └──────────┘ └──────────┘            │
├─────────────────────────────────────────────────────┤
│            Human-in-the-Loop Validation              │
└─────────────────────────────────────────────────────┘
```

---

## 仓库文档约定

- 现状文档统一收在 `docs/`：
  - `docs/design/` — 决策与设计（ADR、需求、架构、FR、BHS、章程、验收指标等）
  - `docs/deploy/` — 部署与运维（DSH-Docker、防护 Runbook、前端路由）
  - `docs/research/` — 采纳的调研与竞品分析
- 脑暴/过程性文档、废弃评估**不入库**（工作区 `.docs-trash/` 归档）
- `keys/`、`.docs-trash/`、`.superpowers/` 已 gitignore，禁止提交密钥

## 参考资料

- Level 2 框架原文：https://agentic-dlc.com/chapters/level-2.html
- BHS 定义：`docs/design/bhs-definition.md`
- 项目章程：`docs/design/项目章程-ai-dlc-l2打包项目.md`
- 各阶段详细设计：见 `docs/design/` 内 FR-01、SK04、需求文档、架构设计、接缝设计等
- 环境类已知问题：DSH GUI「历史加载失败：The user aborted a request.（internal）」根因与修复见 `docs/deploy/DSH-历史加载失败-超时修复.md`
