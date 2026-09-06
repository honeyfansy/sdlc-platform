/**
 * M-ORC-05 — 可复用门禁配置单元（GateProfile）+ 模板阶段绑定（GateProfileBinding）。
 *
 * 目的：让"一套 L1/L2/L3 门禁配置"可被多个流程模板的同一阶段（如 3 个模板的 requirement）
 * 直接复用——维护一处、多处生效。绑定按（模板 id @ 版本 + stageId）锁定，与 FlowTemplate
 * 的版本行同生命周期：快照在 mergeAndLock 冻结点展开 profile，之后 profile 改版不影响已锁定项目。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ node:*。
 */
import type { GateConfig } from '@dlc/contracts';
import { compareVersions } from './template-repository.js';

/** 门禁配置单元：一套可复用的 L1/L2/L3 配置（版本化，主键 (id, version)） */
export interface GateProfile {
  /** 复用标识，如 'req-standard' */
  id: string;
  /** 版本，如 'v1.0.0' */
  version: string;
  /** 展示名，如 '需求标准门禁' */
  name: string;
  /** 可见/可用范围：platform=平台统一维护（推荐）；org=组织内 */
  scope: 'platform' | 'org';
  /** 可选说明 */
  description?: string;
  /** 完整门禁配置（L1/L2/L3） */
  gates: GateConfig;
}

/** 模板阶段 → 门禁配置单元的绑定（主键 (templateId, templateVersion, stageId)） */
export interface GateProfileBinding {
  templateId: string;
  templateVersion: string;
  stageId: string;
  profileId: string;
  /** 缺省 = 解析该 profile 当前最新版本 */
  profileVersion?: string;
}

/** 门禁配置单元仓储抽象 */
export interface GateProfileRepository {
  save(profile: GateProfile): Promise<void>;
  get(id: string, version: string): Promise<GateProfile | undefined>;
  list(id?: string): Promise<GateProfile[]>;
  delete(id: string, version: string): Promise<void>;
}

/** 模板阶段绑定仓储抽象 */
export interface GateProfileBindingRepository {
  save(binding: GateProfileBinding): Promise<void>;
  get(templateId: string, templateVersion: string, stageId: string): Promise<GateProfileBinding | undefined>;
  listByTemplate(templateId: string, templateVersion: string): Promise<GateProfileBinding[]>;
  delete(templateId: string, templateVersion: string, stageId: string): Promise<void>;
}

/** 按版本取 profile 当前最新版本（list 返回版本 新→旧，取首个）；空列表返回 undefined */
export async function latestProfile(
  repo: Pick<GateProfileRepository, 'list'>,
  id: string,
): Promise<GateProfile | undefined> {
  const list = await repo.list(id);
  return list.length > 0 ? list[0] : undefined;
}

const KEY_SEP = '\u0000';

function profileKey(id: string, version: string): string {
  return `${id}${KEY_SEP}${version}`;
}

function bindingKey(templateId: string, templateVersion: string, stageId: string): string {
  return `${templateId}${KEY_SEP}${templateVersion}${KEY_SEP}${stageId}`;
}

/** 内存门禁配置单元仓储（单测/本地；数据深拷贝防外部改坏） */
export class InMemoryGateProfileRepository implements GateProfileRepository {
  private readonly store = new Map<string, GateProfile>();

  async save(profile: GateProfile): Promise<void> {
    this.store.set(profileKey(profile.id, profile.version), structuredClone(profile));
  }

  async get(id: string, version: string): Promise<GateProfile | undefined> {
    const p = this.store.get(profileKey(id, version));
    return p === undefined ? undefined : structuredClone(p);
  }

  async list(id?: string): Promise<GateProfile[]> {
    const out: GateProfile[] = [];
    for (const p of this.store.values()) {
      if (id === undefined || p.id === id) out.push(structuredClone(p));
    }
    return out.sort((a, b) => compareVersions(b.version, a.version));
  }

  async delete(id: string, version: string): Promise<void> {
    this.store.delete(profileKey(id, version));
  }
}

/** 内存模板阶段绑定仓储（单测/本地；数据深拷贝） */
export class InMemoryGateProfileBindingRepository implements GateProfileBindingRepository {
  private readonly store = new Map<string, GateProfileBinding>();

  async save(binding: GateProfileBinding): Promise<void> {
    this.store.set(
      bindingKey(binding.templateId, binding.templateVersion, binding.stageId),
      structuredClone(binding),
    );
  }

  async get(
    templateId: string,
    templateVersion: string,
    stageId: string,
  ): Promise<GateProfileBinding | undefined> {
    const b = this.store.get(bindingKey(templateId, templateVersion, stageId));
    return b === undefined ? undefined : structuredClone(b);
  }

  async listByTemplate(templateId: string, templateVersion: string): Promise<GateProfileBinding[]> {
    const out: GateProfileBinding[] = [];
    for (const b of this.store.values()) {
      if (b.templateId === templateId && b.templateVersion === templateVersion) {
        out.push(structuredClone(b));
      }
    }
    return out;
  }

  async delete(templateId: string, templateVersion: string, stageId: string): Promise<void> {
    this.store.delete(bindingKey(templateId, templateVersion, stageId));
  }
}

/**
 * 平台预置的种子配置单元（人机三阶段基础档）。
 *
 * 规则仅用已实现的白名单通用规则（required-artifact-types / checksum-present）：
 * - prepare     → 产物 type='doc'（文档驱动 SDLC 下准备阶段文档归类为 doc）
 * - requirement → 'req-doc'
 * - architecture→ 'arch-doc'
 * L1 显式配 artifact-ref.schema.json：触发产物契约校验（metaHeader 基础检查 + ArtifactRef 形状 + G-12 版本兼容）。
 */
export function buildSeedGateProfiles(): GateProfile[] {
  const v = 'v1.0.0';
  return [
    {
      id: 'prepare-standard',
      version: v,
      name: '准备阶段标准门禁',
      scope: 'platform',
      description: '准备（charter/baseline 文档）基础档：产物契约校验 + 类型齐备 + checksum + 通用 L3 标志（shadow）。',
      gates: {
        l1: { schema: 'artifact-ref.schema.json' },
        l2: { rules: ['required-artifact-types:doc', 'checksum-present'] },
        l3: { evaluatorRef: 'ruleset/l3-rules@l3-rules-v1', mode: 'shadow' },
      },
    },
    {
      id: 'req-standard',
      version: v,
      name: '需求阶段标准门禁',
      scope: 'platform',
      description: '需求（req-doc）基础档：产物契约校验 + 类型齐备 + checksum + 需求 L3 规则集（NFR/验收可测性，shadow）。',
      gates: {
        l1: { schema: 'artifact-ref.schema.json' },
        l2: { rules: ['required-artifact-types:req-doc', 'checksum-present'] },
        l3: { evaluatorRef: 'ruleset/l3-rules@l3-rules-requirement-v1', mode: 'shadow' },
      },
    },
    {
      id: 'arch-standard',
      version: v,
      name: '架构阶段标准门禁',
      scope: 'platform',
      description: '架构（arch-doc）基础档：产物契约校验 + 类型齐备 + checksum + 架构 L3 规则集（trade-off/ADR，shadow）。',
      gates: {
        l1: { schema: 'artifact-ref.schema.json' },
        l2: { rules: ['required-artifact-types:arch-doc', 'checksum-present'] },
        l3: { evaluatorRef: 'ruleset/l3-rules@l3-rules-architecture-v1', mode: 'shadow' },
      },
    },
  ];
}
