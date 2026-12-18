/**
 * 平台提示词基线库（ADR-014 D3-2）。
 *
 * 每阶段预置 2 个平台基线（scope='platform'）：团队不能直接引用，必须先 fork 成 team 模板
 * 再改写（`POST /api/v1/prompts/:id/fork`），这样平台升级基线不会静默改变团队行为。
 *   - standard：按平台完整流程与产物契约执行（缺省选择）；
 *   - lean：小改动/试点迭代用的轻量基线，产物最小集，可读性优先。
 *
 * 基线只写「阶段任务」（映射 promptPack.stageTask）；骨架与系统约束由平台常量提供，团队不可改。
 */
import type { PromptLibrary, PromptTemplate } from './index.js';

const VERSION = 'v1.0.0';

function baseline(stageId: string, variant: 'standard' | 'lean', content: string): PromptTemplate {
  return {
    id: `baseline:${stageId}:${variant}`,
    name: `平台基线·${stageId}（${variant === 'standard' ? '标准' : '轻量'}）`,
    stageId,
    version: VERSION,
    content,
    scope: 'platform',
    tags: ['baseline', variant],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

export const PLATFORM_PROMPT_BASELINES: readonly PromptTemplate[] = [
  // ---- prepare ----
  baseline(
    'prepare',
    'standard',
    '准备与范围界定：\n1. 梳理业务目标、范围边界（做/不做）与关键假设；\n2. 产出项目 Backlog（可交付项拆解）与风险登记；\n3. 产物写入 workspace，供后续阶段引用。',
  ),
  baseline(
    'prepare',
    'lean',
    '轻量准备：用一页说明目标、范围（做/不做）与 Top3 风险即可，其余细节留给后续阶段补齐。',
  ),
  // ---- requirement ----
  baseline(
    'requirement',
    'standard',
    '需求分析：\n1. 将业务简报转化为结构化需求文档（角色、场景、功能/非功能需求）；\n2. 每条需求给出可验证的验收标准（Given/When/Then 或等价条目）；\n3. 标注不明确项与假设，避免把猜测写成结论。',
  ),
  baseline(
    'requirement',
    'lean',
    '轻量需求：列出核心用户故事与对应验收标准（每条 1–3 条可验证断言），非功能需求只写硬约束项。',
  ),
  // ---- architecture ----
  baseline(
    'architecture',
    'standard',
    '架构设计：\n1. 给出总体架构（模块划分、数据流、外部依赖）与关键技术选型理由；\n2. 对关键取舍写 ADR（背景、选项、决定、后果）；\n3. 声明代码仓库/分支与部署形态（与仓库 git 工程声明一致）。',
  ),
  baseline(
    'architecture',
    'lean',
    '轻量架构：画清模块边界与关键数据流，只对「不选另一方案会怎样」写一段 ADR 摘要；复用既有基础设施，不引入新中间件。',
  ),
  // ---- test-strategy ----
  baseline(
    'test-strategy',
    'standard',
    '测试策略：\n1. 明确测试范围（单元/集成/端到端）与不做项；\n2. 定义入口准则、出口准则与质量阈值（通过率、覆盖率）；\n3. 标出高风险路径与对应的测试手段。',
  ),
  baseline(
    'test-strategy',
    'lean',
    '轻量测试策略：只定核心路径的验证方式与出口条件（全部通过 + 关键路径覆盖），其余按平台缺省。',
  ),
  // ---- test-case ----
  baseline(
    'test-case',
    'standard',
    '测试用例：\n1. 为每条验收标准映射至少一条用例（正常、边界、异常）；\n2. 每条用例写清前置条件、步骤与预期结果；\n3. 需要自动化时在一开始就写进用例（后续 develop/test 会绑定 gitRef）。',
  ),
  baseline(
    'test-case',
    'lean',
    '轻量用例：按验收标准写正常 + 异常路径用例，步骤合并成一句可执行描述，预期结果必须可判定。',
  ),
  // ---- develop ----
  baseline(
    'develop',
    'standard',
    '代码实现：\n1. 按需求与架构实现代码，保持小步提交、提交信息清楚；\n2. 附关键实现说明（改动点、依赖、运行方式）；\n3. 本地能跑的校验先跑通，不把明显错误留给下一阶段。',
  ),
  baseline(
    'develop',
    'lean',
    '轻量实现：优先最小可用改动，复用现有模块；不做顺手重构，不引入新依赖；写完在说明里列清改动文件与验证命令。',
  ),
  // ---- code-review ----
  baseline(
    'code-review',
    'standard',
    '代码评审：\n1. 对照需求与架构检查正确性、边界处理与错误语义；\n2. 检查可维护性、可测试性与安全隐患；\n3. 给出明确结论（通过/打回）与可执行的修改清单，按严重级排序。',
  ),
  baseline(
    'code-review',
    'lean',
    '轻量评审：只拦正确性、安全与数据破坏类问题；风格问题记为建议不阻断，结论给通过或打回 + 必改项。',
  ),
  // ---- test ----
  baseline(
    'test',
    'standard',
    '测试执行：\n1. 运行用例/自动化测试并产出测试结果报告（通过/失败/覆盖率）；\n2. 失败项给出复现步骤与初步定位，不隐藏失败；\n3. 对照测试策略的出口准则给出结论。',
  ),
  baseline(
    'test',
    'lean',
    '轻量测试执行：跑通核心路径与失败重放，报告写明通过/失败数与是否有阻断缺陷即可。',
  ),
  // ---- document ----
  baseline(
    'document',
    'standard',
    '文档归档：\n1. 把前置阶段需归档的产物文档（准备、需求、架构设计、用例、验收报告）整理进 archive/ 目录；\n2. 输出 ARCHIVE.md 清单（文档名、来源阶段、摘要）；\n3. 不改动/删除上游文档；代码不归档（代码已在 develop 提交 git）。',
  ),
  baseline(
    'document',
    'lean',
    '轻量归档：建 archive/ 目录 + ARCHIVE.md 清单，列出前置阶段产物文档与一句话摘要，不改动原文。',
  ),
];

/**
 * 幂等补齐平台基线到模板库：已存在的 id 不覆盖（避免覆盖平台升级前的旧行或人为调整）。
 * 返回本次新增的模板 id 列表。组合根启动时调用（api compose）。
 */
export async function seedBaselines(library: PromptLibrary): Promise<string[]> {
  const added: string[] = [];
  for (const tpl of PLATFORM_PROMPT_BASELINES) {
    const existing = await library.get(tpl.id);
    if (existing !== undefined) continue;
    await library.save(tpl);
    added.push(tpl.id);
  }
  return added;
}