/**
 * DefaultAccessProfile — 阶段接入深度四态 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.accessProfile`，构造时预置 7 个阶段的四态标注
 * （WBS 4.2 阶段四态 + 档位阶梯 D0-D3，每个阶段一格标注接入深度）：
 *
 *   prepare=manual(D1)      需求准备：人工起草（AI 不介入）
 *   requirement=ai-assisted(D2)     需求：AI 辅助将业务简报转结构化需求/矛盾检测，人类决策
 *   architecture=manual(D1)         架构设计：人工决策（Trade-off 由人拍板）
 *   develop=ai-driven(D3)       AI 主导开发 + 人工验证（Level 2 的 Decision-Maker/Validator）
 *   test=ai-driven(D3)      AI 主导测试套件 + 人工验证（门禁由系统级 hook 把关）
 *   document=ai-assisted(D2)     文档：AI 自动填充 ADR/技术规格，人工审校
 *   cicd=skip(D0)           流水线阶段跳过：当前裁剪掉，不进运行范围
 *
 * Provider name = 'default-access-profile'（经 `providerName()` 自报，与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 同约定）：
 * 作为 Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber 卸载
 * 时自动撤销注册。
 *
 * ── 真实落地接 contracts ──────────────────────────────────────────────────
 * contracts 的 stage-node.mode（@dlc/contracts：StageNode.mode / StageState.mode）
 * 现仅 'ai' | 'manual' | 'skip' 三态；真实落地需扩为四态（'ai' 拆分为 'ai-assisted' |
 * 'ai-driven'）。届时本 Provider 的预置表可整体迁入 contracts schema（pipeline.json
 * 的 StageState.mode），本 seam 退化为运行时装配层——把 contracts 里的 mode 读进
 * accessProfile，供编排层按配置裁剪运行范围。
 */
import { Context } from '@deepseek-ai/cordis'
import {
  AccessProfileRuntime,
  type AccessMode,
  type AccessProfileEntry,
} from './definition.js'

/** 档位阶梯 D0-D3：与 mode 一一对应（skip→D0 / manual→D1 / ai-assisted→D2 / ai-driven→D3）。 */
const TIER_BY_MODE: Record<AccessMode, string> = {
  skip: 'D0',
  manual: 'D1',
  'ai-assisted': 'D2',
  'ai-driven': 'D3',
}

/** 预置 7 阶段四态（WBS 4.2：prepare / requirement / architecture / develop / test / document / cicd）。 */
const presetEntries: AccessProfileEntry[] = [
  { stageId: 'prepare', mode: 'manual', tier: TIER_BY_MODE.manual },
  { stageId: 'requirement', mode: 'ai-assisted', tier: TIER_BY_MODE['ai-assisted'] },
  { stageId: 'architecture', mode: 'manual', tier: TIER_BY_MODE.manual },
  { stageId: 'develop', mode: 'ai-driven', tier: TIER_BY_MODE['ai-driven'] },
  { stageId: 'test', mode: 'ai-driven', tier: TIER_BY_MODE['ai-driven'] },
  { stageId: 'document', mode: 'ai-assisted', tier: TIER_BY_MODE['ai-assisted'] },
  { stageId: 'cicd', mode: 'skip', tier: TIER_BY_MODE.skip },
]

export class DefaultAccessProfile extends AccessProfileRuntime {
  /** key = stageId；value = 接入深度标注（set 语义：重复 stageId 覆盖，可动态调整）。 */
  private readonly entries = new Map<string, AccessProfileEntry>()

  constructor(ctx: Context) {
    super(ctx)
    for (const entry of presetEntries) {
      this.set(entry)
    }
  }

  /** Provider 自报标识：default-access-profile。 */
  override providerName(): string {
    return 'default-access-profile'
  }

  override set(entry: AccessProfileEntry): void {
    this.entries.set(entry.stageId, entry)
  }

  override get(stageId: string): AccessProfileEntry | undefined {
    return this.entries.get(stageId)
  }

  override list(): AccessProfileEntry[] {
    return [...this.entries.values()]
  }
}

export default DefaultAccessProfile
