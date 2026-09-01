/**
 * DefaultSkillRegistry — skill 实体 + 组合 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.skills`，构造时预置 SK-01~SK-07 真实 skill 实体
 * （对应 WBS/CLAUDE.md 的 7 个子 Skill，每个映射一个 SDLC 阶段 stage）：
 *   - SK-01 requirements-skill   （stage='requirement'）  需求：用户故事→结构化需求/矛盾检测/验收标准
 *   - SK-02 architecture-skill   （stage='architecture'） 架构：方案设计/ADR/数据模型/Trade-off
 *   - SK-03 development-skill    （stage='develop'）  开发：代码生成/PR预检/风格/安全/逻辑
 *   - SK-04 testing-skill        （stage='test'） 测试：测试用例/测试数据/覆盖率门禁
 *   - SK-05 documentation-skill  （stage='document'）  文档：ADR 自动填充/技术规格/用户指南
 *   - SK-06 orchestration-skill  （stage='*'）    编排层：5 阶段编排/产物流转/子 Skill 调度/断点续跑
 *   - SK-07 monitoring-skill     （stage='*'）    监控层：指标采集/异常检测/优化建议
 *
 * 五阶段各一个 stage 专属 skill；SK-06 / SK-07 是跨阶段层 skill（stage='*'，
 * 随行每个 stage 的编排与监控）。stage → skill → handler 分派由
 * resolveByStage(stageId) 完成：exact 命中 + 跨阶段层随行（见 definition.ts 文件头
 * 注释的 G-10a 路由说明）。orc-flow / worker 侧的真正路由接线属 G-10 后续。
 *
 * Provider name = 'default-skills'（经 `providerName()` 自报，与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 同约定）：
 * 作为 Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber
 * 卸载时自动撤销注册。
 *
 * 两条寻址路径并存：
 *   - resolve(dimensions) —— 「组合」语义：每个输入维度命中一个 skill，按输入维度
 *     顺序收集并按 skill id 去重（面向「一个需求挂多个能力包」）。
 *   - resolveByStage(stageId) —— 「按阶段路由」语义：StageHandler 派发执行体时取回
 *     stage 专属 skill + 跨阶段层 skill（面向「阶段 → skill → handler」）。
 */
import { Context } from '@deepseek-ai/cordis'
import { SkillRegistry, type Skill } from './definition.js'

/** 预置 SK-01~SK-07 真实 skill 实体：agent + 规范 + 单测 + 工具 + 产物类型（可插拔能力包）。 */
const presetSkills: Skill[] = [
  {
    id: 'requirements-skill',
    name: 'SK-01 Requirements Skill',
    dimensions: ['requirements', 'req'],
    agent: 'execution:mock',
    promptRef: 'prompt/req',
    stage: 'requirement',
    lintRules: [],
    tools: ['file_editor'],
    artifactTypes: ['doc'],
  },
  {
    id: 'architecture-skill',
    name: 'SK-02 Architecture Skill',
    dimensions: ['architecture', 'arch'],
    agent: 'execution:mock',
    promptRef: 'prompt/arch',
    stage: 'architecture',
    lintRules: [],
    tools: ['file_editor'],
    artifactTypes: ['doc'],
  },
  {
    id: 'development-skill',
    name: 'SK-03 Development Skill',
    dimensions: ['development', 'dev', 'code'],
    language: 'typescript',
    agent: 'execution:mock',
    promptRef: 'prompt/dev',
    stage: 'develop',
    lintRules: ['no-console', 'no-todo'],
    testFramework: 'vitest',
    tools: ['file_editor', 'terminal'],
    artifactTypes: ['code'],
  },
  {
    id: 'testing-skill',
    name: 'SK-04 Testing Skill',
    dimensions: ['testing', 'test', 'qa'],
    language: 'typescript',
    agent: 'execution:mock',
    promptRef: 'prompt/test',
    stage: 'test',
    lintRules: [],
    testFramework: 'vitest',
    coverageFloor: 80,
    tools: ['file_editor', 'terminal'],
    artifactTypes: ['test-result'],
  },
  {
    id: 'documentation-skill',
    name: 'SK-05 Documentation Skill',
    dimensions: ['documentation', 'doc', 'docs'],
    agent: 'execution:mock',
    promptRef: 'prompt/doc',
    stage: 'document',
    lintRules: [],
    tools: ['file_editor'],
    artifactTypes: ['doc'],
  },
  {
    // 跨阶段层 skill：不绑定单一 SDLC 阶段（stage='*'），随行每个 stage 的编排。
    id: 'orchestration-skill',
    name: 'SK-06 Orchestration Skill（编排层）',
    dimensions: ['orchestration', 'orchestrator'],
    agent: 'execution:mock',
    stage: '*',
    lintRules: [],
    tools: ['file_editor', 'terminal'],
    artifactTypes: [],
  },
  {
    // 跨阶段层 skill：不绑定单一 SDLC 阶段（stage='*'），随行每个 stage 的监控。
    id: 'monitoring-skill',
    name: 'SK-07 Monitoring Skill（监控层）',
    dimensions: ['monitoring', 'monitor', 'observability'],
    agent: 'execution:mock',
    stage: '*',
    lintRules: [],
    tools: ['file_editor'],
    artifactTypes: [],
  },
]

export class DefaultSkillRegistry extends SkillRegistry {
  /** key = skill id；value = 注册时的完整 skill（含 stage / dimensions / agent / lintRules / tools / artifactTypes）。 */
  private readonly skills = new Map<string, Skill>()

  constructor(ctx: Context) {
    super(ctx)
    for (const skill of presetSkills) {
      this.register(skill)
    }
  }

  /** Provider 自报标识：default-skills（与 seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'default-skills'
  }

  override register(skill: Skill): void {
    if (this.skills.has(skill.id)) {
      throw new Error(`skill already registered: ${skill.id}`)
    }
    this.skills.set(skill.id, skill)
  }

  /**
   * 组合解析：每个输入维度 → 命中该维度的 skill，按输入维度顺序、按 skill id
   * 去重。维度比较大小写不敏感；未知维度被忽略（不抛错，供调用方降级）。
   */
  override resolve(dimensions: string[]): Skill[] {
    const result: Skill[] = []
    const seen = new Set<string>()
    for (const dimension of dimensions) {
      const norm = dimension.trim().toLowerCase()
      for (const skill of this.skills.values()) {
        const matched = skill.dimensions.some((d) => d.trim().toLowerCase() === norm)
        if (matched && !seen.has(skill.id)) {
          seen.add(skill.id)
          result.push(skill)
        }
      }
    }
    return result
  }

  /**
   * 按 SDLC 阶段解析（StageHandler 路由入口）：先按 stage 精确命中（'develop' →
   * development-skill），再追加 stage='*' 的跨阶段层 skill（SK-06 编排 / SK-07
   * 监控，随行每个 stage）。stage 比较大小写不敏感；未知阶段只返回跨阶段层 skill
   * （不抛错，供调用方降级）。未映射 stage 的 skill 不参与本解析。
   */
  override resolveByStage(stageId: string): Skill[] {
    const norm = stageId.trim().toLowerCase()
    const exact: Skill[] = []
    const crossCutting: Skill[] = []
    for (const skill of this.skills.values()) {
      const stage = skill.stage?.trim().toLowerCase()
      if (stage === undefined) continue
      if (stage === norm) {
        exact.push(skill)
      } else if (stage === '*') {
        crossCutting.push(skill)
      }
    }
    return [...exact, ...crossCutting]
  }

  override list(): Skill[] {
    return [...this.skills.values()]
  }
}

export default DefaultSkillRegistry
