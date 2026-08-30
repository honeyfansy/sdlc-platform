/**
 * DefaultSkillRegistry — skill 实体 + 组合 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.skills`，构造时预置 3 个 skill：
 *   - frontend-web    （dimensions:['frontend']）   前端 skill：TS + no-console/no-todo + vitest
 *   - backend-api     （dimensions:['backend']）    后台 skill：TS + no-console/naming-convention + vitest
 *   - frontend-backend（dimensions:['fullstack']）  反例 skill：定制合并的「全栈 skill」，
 *     仅作对照演示——不推荐（N 个维度 → 2^N 种定制组合，组合爆炸）。
 *
 * Provider name = 'default-skills'（经 `providerName()` 自报，与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 同约定）：
 * 作为 Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber
 * 卸载时自动撤销注册。
 *
 * resolve(dimensions) 是「组合」语义：每个输入维度命中一个 skill，按输入维度顺序
 * 收集并按 skill id 去重。resolve(['frontend','backend']) → [frontend-web,
 * backend-api]（2 个 skill 组合，一个需求挂多个 skill）；resolve(['fullstack'])
 * → [frontend-backend]（标注反例，仅作对照）。
 */
import { Context } from '@deepseek-ai/cordis'
import { SkillRegistry, type Skill } from './definition.js'

/** 预置 3 个 skill：agent + 规范 + 单测 + 工具 + 产物类型（可插拔能力包）。 */
const presetSkills: Skill[] = [
  {
    id: 'frontend-web',
    name: 'Frontend Web Skill',
    dimensions: ['frontend'],
    language: 'typescript',
    agent: 'execution:mock',
    lintRules: ['no-console', 'no-todo'],
    testFramework: 'vitest',
    tools: ['file_editor', 'terminal'],
    artifactTypes: ['code'],
  },
  {
    id: 'backend-api',
    name: 'Backend API Skill',
    dimensions: ['backend'],
    language: 'typescript',
    agent: 'execution:mock',
    lintRules: ['no-console', 'naming-convention'],
    testFramework: 'vitest',
    tools: ['file_editor', 'terminal'],
    artifactTypes: ['code'],
  },
  {
    // ── 反例标注：定制合并的「前端+后台全栈 skill」─────────────────────────
    // 仅作对照演示，不推荐。定制合并会组合爆炸：N 个独立维度 → 2^N 种定制组合
    // （或 C(N,k) 个全栈变体），每新增一个维度都要新增一批合并 skill。
    // 标准做法是组合：一个需求挂 frontend-web + backend-api 两个 skill 并存，
    // 而不是定制一个 frontend-backend 全栈 skill（见 consumer.ts 的演示）。
    id: 'frontend-backend',
    name: 'Frontend+Backend Merged Skill（反例：不推荐定制合并）',
    dimensions: ['fullstack'],
    language: 'typescript',
    agent: 'execution:mock',
    lintRules: ['no-console', 'no-todo', 'naming-convention'],
    testFramework: 'vitest',
    tools: ['file_editor', 'terminal'],
    artifactTypes: ['code'],
  },
]

export class DefaultSkillRegistry extends SkillRegistry {
  /** key = skill id；value = 注册时的完整 skill（含 dimensions / agent / lintRules / tools / artifactTypes）。 */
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

  override list(): Skill[] {
    return [...this.skills.values()]
  }
}

export default DefaultSkillRegistry
