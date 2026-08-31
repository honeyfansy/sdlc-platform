/**
 * @dlc/toolkit — 工具包 v1：4 层（手册/模板/规则/经验）+ 成熟度三档（草案/已验证/标准），试点资产分级打包。
 *
 * 试点资产分级（成熟度三档：草案/已验证/标准）打包推广工具包 v1，4 层：手册/模板/规则/经验。
 *
 * 与 @dlc/prompt-library / @dlc/knowledge-base 同一模式：抽象接口 Toolkit + InMemory 实现
 * （叶子包，只依赖 @dlc/contracts），组合根（@dlc/api）注入真实实现。纯 TS，不跨语言 JSON Schema。
 *
 * 成熟度升档（draft → validated → standard）：
 *  - 只允许正向升档，禁止降档/跳档；
 *  - 升 standard 需「双团队验证」——MVP 用 promote 记录承载：每次 promote 到 validated 记一条
 *    验证记录（一个团队的验证），累计 ≥2 条记录后（双团队）才允许升 standard。
 *
 * 导出（exportMarkdown）：输出 4 层工具包 markdown，文件头按编排层契约 #5「产物元信息头」输出
 * type / stage / generated_at（前 3 行）+ contractVersion，与 @dlc/contracts 的 CONTRACT_VERSION 对齐。
 */
import { CONTRACT_VERSION } from '@dlc/contracts';
import type { MetaHeader } from '@dlc/contracts';

/** 工具包 4 层（手册/模板/规则/经验），导出顺序即层级展示顺序。 */
export const TOOLKIT_LAYERS = ['manual', 'template', 'rule', 'experience'] as const;
export type ToolkitLayer = (typeof TOOLKIT_LAYERS)[number];

/** 成熟度三档（草案/已验证/标准），升档方向 draft → validated → standard。 */
export const TOOLKIT_MATURITIES = ['draft', 'validated', 'standard'] as const;
export type ToolkitMaturity = (typeof TOOLKIT_MATURITIES)[number];

/** 成熟度档位序号（升档判定用）。 */
const MATURITY_RANK: Record<ToolkitMaturity, number> = {
  draft: 0,
  validated: 1,
  standard: 2,
};

/** 层 → 中文标签（exportMarkdown 章节标题用）。 */
export const LAYER_LABEL: Record<ToolkitLayer, string> = {
  manual: '手册',
  template: '模板',
  rule: '规则',
  experience: '经验',
};

/** 成熟度 → 中文标签（exportMarkdown 展示用）。 */
export const MATURITY_LABEL: Record<ToolkitMaturity, string> = {
  draft: '草案',
  validated: '已验证',
  standard: '标准',
};

/** 工具包资产：4 层 × 成熟度三档分级打包的最小单元。 */
export interface ToolkitAsset {
  id: string;
  /** 所属层：manual（手册）/ template（模板）/ rule（规则）/ experience（经验）。 */
  layer: ToolkitLayer;
  /** 成熟度：draft（草案）/ validated（已验证）/ standard（标准）。 */
  maturity: ToolkitMaturity;
  title: string;
  content: string;
  version: string;
}

/** list 过滤条件：按层和/或成熟度过滤（缺省不过滤该维度）。 */
export interface ToolkitFilter {
  layer?: ToolkitLayer;
  maturity?: ToolkitMaturity;
}

/** 验证记录（MVP 承载「双团队验证」）：一次 promote 到 validated 即一条记录。 */
export interface ToolkitValidationRecord {
  /** 验证时间（ISO 8601）。 */
  at: string;
  /** MVP：可选团队标识；缺省时每次 promote 调用即视为一个团队的验证记录。 */
  by?: string;
}

/** 工具包仓储接口（抽象接缝；InMemory 为缺省实现，集成阶段可换持久化实现）。 */
export interface Toolkit {
  /** 新增资产（id 唯一；重复 id 抛错）。 */
  add(asset: ToolkitAsset): void;
  /** 列出资产；可按 layer / maturity 过滤。 */
  list(filter?: ToolkitFilter): ToolkitAsset[];
  /**
   * 成熟度升档（draft → validated → standard）：
   *  - 只允许正向升档，禁止降档/跳档；
   *  - 升 standard 需双团队验证 —— MVP 用 promote 记录承载：≥2 次 promote 到 validated 记录后允许。
   */
  promote(id: string, maturity: ToolkitMaturity): void;
  /** 导出 4 层工具包 markdown（文件头含产物元信息头 type/stage/generated_at）。 */
  exportMarkdown(): string;
}

/** InMemory 实现（测试/默认，重启不持久）。 */
export class InMemoryToolkit implements Toolkit {
  private readonly store = new Map<string, ToolkitAsset>();
  private readonly validations = new Map<string, ToolkitValidationRecord[]>();

  add(asset: ToolkitAsset): void {
    if (this.store.has(asset.id)) {
      throw new Error(`[toolkit] add 失败：资产 id 已存在（${asset.id}）`);
    }
    this.store.set(asset.id, { ...asset });
  }

  list(filter: ToolkitFilter = {}): ToolkitAsset[] {
    return [...this.store.values()].filter(
      (a) =>
        (filter.layer === undefined || a.layer === filter.layer) &&
        (filter.maturity === undefined || a.maturity === filter.maturity),
    );
  }

  promote(id: string, maturity: ToolkitMaturity): void {
    const asset = this.store.get(id);
    if (!asset) {
      throw new Error(`[toolkit] promote 失败：资产不存在（id=${id}）`);
    }
    const current = asset.maturity;
    const targetRank = MATURITY_RANK[maturity];
    const currentRank = MATURITY_RANK[current];
    if (targetRank < currentRank) {
      throw new Error(`[toolkit] promote 失败：不允许降档（${current} → ${maturity}）`);
    }

    if (maturity === 'validated') {
      // 允许从 draft 升 validated，也允许重复 promote 到 validated（第二次即第二个团队验证记录）。
      const records = this.validations.get(id) ?? [];
      this.validations.set(id, [...records, { at: new Date().toISOString() }]);
      asset.maturity = 'validated';
      return;
    }

    if (maturity === 'standard') {
      if (current === 'standard') {
        throw new Error(`[toolkit] promote 失败：已是最高档 standard（id=${id}）`);
      }
      if (current !== 'validated') {
        throw new Error(`[toolkit] promote 失败：只能从 validated 升 standard（当前=${current}）`);
      }
      const records = this.validations.get(id) ?? [];
      if (records.length < 2) {
        throw new Error(
          `[toolkit] promote 失败：需双团队验证（≥2 次 validated 记录，当前 ${records.length} 条）才能升 standard`,
        );
      }
      asset.maturity = 'standard';
      return;
    }

    // maturity === 'draft'：升档目标为 draft 无意义。
    throw new Error(`[toolkit] promote 失败：升档目标无效（${maturity}）`);
  }

  exportMarkdown(): string {
    // 产物元信息头（编排层契约 #5：前 3 行 type / stage / generated_at）。
    const header: MetaHeader = {
      type: 'doc',
      stage: 'toolkit',
      generated_at: new Date().toISOString(),
      contractVersion: CONTRACT_VERSION,
      based_on: {},
    };
    const lines: string[] = [
      `type: ${header.type}`,
      `stage: ${header.stage}`,
      `generated_at: ${header.generated_at}`,
      `contractVersion: ${header.contractVersion}`,
      '',
      '# 工具包 v1（4 层：手册/模板/规则/经验）',
      '',
    ];
    for (const layer of TOOLKIT_LAYERS) {
      lines.push(`## ${LAYER_LABEL[layer]}（${layer}）`, '');
      const assets = this.list({ layer });
      if (assets.length === 0) {
        lines.push('（无资产）', '');
        continue;
      }
      for (const a of assets) {
        lines.push(`### ${a.title}`, '');
        lines.push(`- id: ${a.id}`);
        lines.push(`- 成熟度: ${MATURITY_LABEL[a.maturity]}（${a.maturity}）`);
        lines.push(`- 版本: ${a.version}`);
        lines.push('- 内容:', '');
        lines.push(a.content, '');
      }
    }
    return lines.join('\n');
  }
}
