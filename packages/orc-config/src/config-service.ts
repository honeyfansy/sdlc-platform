/**
 * M-ORC-05 — ConfigServiceImpl（实现 @dlc/contracts-internal 的 ConfigService 接缝，I-16~I-19）。
 *
 * - mergeAndLock（I-16 / F-1001~1003）：global→team→project 三层合并 + 生成项目实例配置快照，
 *   锁定 templateRef 版本（运行期零漂移，F-1004）；门禁只严不松（F-1002）。
 * - validate（I-17 / F-1005）：无环/依赖合法/阶段齐备/连通性，不过不允许发布。
 * - publish（I-18 / F-1004）：draft→in-review→active；不可从 draft 直接 active；
 *   新版本生效后旧 active 版本转 superseded。
 * - resolveStageConfig（I-19）：从快照解析某 stageId 的合并后 StageConfig。
 */
import type {
  ConfigService,
  MergeAndLockInput,
  ProjectTemplateSnapshot,
  PublishResult,
  ResolveStageConfigInput,
  ValidationResult,
} from '@dlc/contracts-internal';
import type { FlowTemplate, GateConfig, StageConfig, StageConfigOverride, StageNode } from '@dlc/contracts';
import { ConfigError } from './errors.js';
import {
  latestProfile,
  type GateProfileBinding,
  type GateProfileBindingRepository,
  type GateProfileRepository,
} from './gate-profile.js';
import { composeGlobalBaselineGate, mergeHumanGate, strictMergeGates } from './merger.js';
import {
  DEFAULT_GLOBAL_TEMPLATE_ID,
  getDefaultGlobalTemplate,
  STAGE_LIBRARY,
} from './stage-library.js';
import {
  compareVersions,
  type TemplateRepository,
} from './template-repository.js';
import { validateFlowTemplate } from './validator.js';

export interface ConfigServiceImplOptions {
  /** 模板仓储（内存 Map 实现见本包；真实 RDS MySQL 留集成阶段） */
  repository: TemplateRepository;
  /** 全局底线模板 id（默认 global/dlc-default；仓库无该 id 的 global 模板时回退内置默认模板） */
  globalBaselineId?: string;
  /** 门禁配置单元仓储（可选；缺省 = 不支持 profile 绑定，行为与旧版一致） */
  profileRepository?: GateProfileRepository;
  /** 模板阶段绑定仓储（可选；缺省 = 不支持 profile 绑定，行为与旧版一致） */
  bindingRepository?: GateProfileBindingRepository;
}

export class ConfigServiceImpl implements ConfigService {
  private readonly repository: TemplateRepository;
  private readonly globalBaselineId: string;
  private readonly profileRepository: GateProfileRepository | undefined;
  private readonly bindingRepository: GateProfileBindingRepository | undefined;

  constructor(options: ConfigServiceImplOptions) {
    this.repository = options.repository;
    this.globalBaselineId = options.globalBaselineId ?? DEFAULT_GLOBAL_TEMPLATE_ID;
    this.profileRepository = options.profileRepository;
    this.bindingRepository = options.bindingRepository;
  }

  /** 展开某阶段绑定：取 profile（锁定版本或最新版本）的门禁配置；缺失 → PROFILE_NOT_FOUND */
  private async resolveBoundProfileGate(
    binding: GateProfileBinding,
    stageId: string,
  ): Promise<GateConfig> {
    if (this.profileRepository === undefined) {
      throw new ConfigError(
        'PROFILE_REPOSITORY_UNAVAILABLE',
        `阶段 ${stageId} 配置了门禁配置单元绑定（profile=${binding.profileId}），但未注入 profile 仓储`,
      );
    }
    const profile =
      binding.profileVersion !== undefined
        ? await this.profileRepository.get(binding.profileId, binding.profileVersion)
        : await latestProfile(this.profileRepository, binding.profileId);
    if (profile === undefined) {
      const ref =
        binding.profileVersion !== undefined
          ? `${binding.profileId}@${binding.profileVersion}`
          : `${binding.profileId}（当前最新）`;
      throw new ConfigError(
        'PROFILE_NOT_FOUND',
        `阶段 ${stageId} 绑定的门禁配置单元 ${ref} 不存在，无法生成快照`,
      );
    }
    return profile.gates;
  }

  // =========================================================================
  // I-16 三层合并 + 快照锁定
  // =========================================================================

  async mergeAndLock(input: MergeAndLockInput): Promise<ProjectTemplateSnapshot> {
    const referenced = await this.repository.get(input.templateRef.id, input.templateRef.version);
    if (referenced === undefined) {
      throw new ConfigError(
        'TEMPLATE_NOT_FOUND',
        `模板 ${input.templateRef.id}@${input.templateRef.version} 不存在，无法生成项目实例快照`,
      );
    }
    if (referenced.status !== 'active') {
      throw new ConfigError(
        'TEMPLATE_NOT_ACTIVE',
        `模板 ${referenced.id}@${referenced.version} 状态为 ${referenced.status}，仅 active 版本可被项目引用（F-1004）`,
      );
    }

    // 层解析：global（底线）→ 引用模板（team 组装 / project 模板）→ 项目微调
    const globalLayer =
      referenced.scope === 'global' ? referenced : await this.resolveGlobalBaseline();
    const refLayer = referenced; // scope=global 时与 globalLayer 同一对象，无碍（就近覆盖）
    const projectNodes = input.projectOverrides?.nodes;

    if (projectNodes !== undefined) {
      this.assertProjectAdjustmentsAllowed(referenced, projectNodes);
    }

    const stageConfigs: Record<string, StageConfig> = {};
    const nodes: StageNode[] = [];

    // 模板阶段 → 门禁配置单元绑定（按引用模板 id@version 锁定；未注入绑定仓储 → 空，行为同旧版）
    const bindingsByStage = new Map<string, GateProfileBinding>();
    if (this.bindingRepository !== undefined) {
      const bindings = await this.bindingRepository.listByTemplate(referenced.id, referenced.version);
      for (const binding of bindings) {
        bindingsByStage.set(binding.stageId, binding);
      }
    }

    for (const node of referenced.nodes) {
      const libDef = STAGE_LIBRARY[node.libraryRef];
      if (libDef === undefined) {
        throw new ConfigError(
          'INVALID_LIBRARY_REF',
          `节点 ${node.stageId} 引用了阶段库之外的阶段 ${String(node.libraryRef)}（F-1000a：团队只组装不新建）`,
        );
      }

      const globalNode = globalLayer.nodes.find((n) => n.stageId === node.stageId);
      const refNode = refLayer.nodes.find((n) => n.stageId === node.stageId);
      const projectNode = projectNodes?.find((n) => n.stageId === node.stageId);

      // ---- 结构字段：optional/mode 就近（project > 引用模板 > global > 阶段库默认）；dependsOn 以引用模板为准 ----
      const optional =
        projectNode?.optional ?? node.optional ?? globalNode?.optional ?? libDef.defaultOptional;
      const mode = projectNode?.mode ?? node.mode ?? globalNode?.mode ?? libDef.defaultMode;

      // ---- 常规配置就近覆盖（F-1003：project > team > global > 阶段库默认）----
      const artifactTypes =
        projectNode?.config?.artifactTypes ??
        refNode?.config?.artifactTypes ??
        globalNode?.config?.artifactTypes ??
        libDef.artifactTypes;
      const promptRef =
        projectNode?.config?.promptRef ??
        refNode?.config?.promptRef ??
        globalNode?.config?.promptRef ??
        libDef.defaultPromptRef;
      // hook id 列表就近覆盖（G-10 M-HOOK-01：project > team > global；无阶段库默认）
      const prevHooks =
        projectNode?.config?.prevHooks ??
        refNode?.config?.prevHooks ??
        globalNode?.config?.prevHooks;
      const postHooks =
        projectNode?.config?.postHooks ??
        refNode?.config?.postHooks ??
        globalNode?.config?.postHooks;

      // ---- 门禁只严不松（F-1002：global 底线 → 绑定 profile → team/引用节点 → project）----
      const baselineGate = composeGlobalBaselineGate(libDef.defaultGates, globalNode?.config?.gates);
      const binding = bindingsByStage.get(node.stageId);
      const profileGate =
        binding === undefined ? undefined : await this.resolveBoundProfileGate(binding, node.stageId);
      const mergedGates = strictMergeGates(baselineGate, [
        profileGate,
        refNode?.config?.gates,
        projectNode?.config?.gates,
      ]);

      // ---- 人工把关就近覆盖（global → 引用模板 → project）----
      const humanGate = mergeHumanGate([
        globalNode?.config?.humanGate ?? libDef.defaultHumanGate,
        refNode?.config?.humanGate,
        projectNode?.config?.humanGate,
      ]);

      // ---- 合并后的节点 config 覆盖（解析值，有内容才挂）----
      const mergedOverride: StageConfigOverride = {
        ...(artifactTypes !== undefined ? { artifactTypes } : {}),
        ...(promptRef !== undefined ? { promptRef } : {}),
        ...(Object.keys(mergedGates).length > 0 ? { gates: mergedGates } : {}),
        ...(humanGate !== undefined ? { humanGate } : {}),
        ...(prevHooks !== undefined ? { prevHooks } : {}),
        ...(postHooks !== undefined ? { postHooks } : {}),
      };

      nodes.push({
        stageId: node.stageId,
        libraryRef: node.libraryRef,
        dependsOn: node.dependsOn,
        optional,
        mode,
        ...(Object.keys(mergedOverride).length > 0 ? { config: mergedOverride } : {}),
      });

      // ---- StageConfig（下发执行单元；templateRef 锁定引用模板版本）----
      stageConfigs[node.stageId] = {
        templateRef: { id: referenced.id, version: referenced.version },
        ...(promptRef !== undefined ? { promptRef } : {}),
        gates: Object.keys(mergedGates).length > 0 ? [mergedGates] : [],
        ...(humanGate !== undefined ? { humanGate } : {}),
        ...(prevHooks !== undefined ? { prevHooks } : {}),
        ...(postHooks !== undefined ? { postHooks } : {}),
      };
    }

    return {
      projectId: input.projectId,
      templateRef: { id: referenced.id, version: referenced.version },
      nodes,
      stageConfigs,
    };
  }

  // =========================================================================
  // I-17 F-1005 校验
  // =========================================================================

  async validate(template: FlowTemplate): Promise<ValidationResult> {
    return validateFlowTemplate(template);
  }

  // =========================================================================
  // I-18 F-1004 版本化发布
  // =========================================================================

  async publish(template: FlowTemplate): Promise<PublishResult> {
    const stored = await this.repository.get(template.id, template.version);
    if (stored === undefined) {
      throw new ConfigError(
        'TEMPLATE_NOT_FOUND',
        `模板 ${template.id}@${template.version} 不存在，无法发布（请先保存）`,
      );
    }
    const now = new Date().toISOString();

    switch (stored.status) {
      case 'draft': {
        // draft → in-review（评审提交；校验是 active 的门禁，不在本步）
        const next: FlowTemplate = { ...template, status: 'in-review', updatedAt: now };
        await this.repository.save(next);
        return { ok: true, version: next.version };
      }
      case 'in-review': {
        // in-review → active：F-1005 必须通过（§5.5：校验不过不允许发布）
        const result = validateFlowTemplate(template);
        if (!result.valid) {
          throw new ConfigError(
            'VALIDATION_FAILED',
            `F-1005 校验不通过，不允许发布为 active：\n- ${result.errors.join('\n- ')}`,
          );
        }
        // 同 id 的其他 active 版本 → superseded（F-1004：旧版不可新建项目引用，可回滚参照）
        const all = await this.repository.list(template.id);
        for (const older of all) {
          if (older.status === 'active' && older.version !== template.version) {
            await this.repository.save({ ...older, status: 'superseded', updatedAt: now });
          }
        }
        const next: FlowTemplate = { ...template, status: 'active', updatedAt: now };
        await this.repository.save(next);
        return { ok: true, version: next.version };
      }
      case 'active':
        throw new ConfigError(
          'INVALID_TRANSITION',
          `模板 ${template.id}@${template.version} 已是 active，不可重复发布`,
        );
      case 'superseded':
        throw new ConfigError(
          'INVALID_TRANSITION',
          `模板 ${template.id}@${template.version} 已 superseded，不可再发布`,
        );
      default: {
        const _exhaustive: never = stored.status;
        throw new ConfigError('INVALID_TRANSITION', `未知模板状态：${String(stored.status)}`);
      }
    }
  }

  // =========================================================================
  // I-19 快照解析
  // =========================================================================

  async resolveStageConfig(input: ResolveStageConfigInput): Promise<StageConfig> {
    const cfg = input.snapshot.stageConfigs[input.stageId];
    if (cfg === undefined) {
      throw new ConfigError('STAGE_NOT_FOUND', `快照中不存在 stageId=${input.stageId} 的合并后 StageConfig`);
    }
    return cfg;
  }

  // =========================================================================
  // 内部辅助
  // =========================================================================

  /** 解析全局底线模板：仓库取 scope=global 且 id=globalBaselineId 的非 superseded 模板（优先 active、版本最高）；无则回退内置默认 */
  private async resolveGlobalBaseline(): Promise<FlowTemplate> {
    const all = await this.repository.list();
    const candidates = all.filter(
      (t) => t.scope === 'global' && t.id === this.globalBaselineId && t.status !== 'superseded',
    );
    if (candidates.length === 0) return getDefaultGlobalTemplate();
    const active = candidates.filter((t) => t.status === 'active');
    const pool = active.length > 0 ? active : candidates;
    return pool.reduce((best, t) => (compareVersions(t.version, best.version) > 0 ? t : best));
  }

  /** 项目微调边界（F-1000b/F-1001）：只允许 启用/跳过可选阶段 + 轻量参数；不得新增阶段/改依赖/改库引用/跳过必做阶段 */
  private assertProjectAdjustmentsAllowed(structural: FlowTemplate, projectNodes: StageNode[]): void {
    const structuralById = new Map(structural.nodes.map((n) => [n.stageId, n]));
    for (const p of projectNodes) {
      const s = structuralById.get(p.stageId);
      if (s === undefined) {
        throw new ConfigError(
          'PROJECT_STRUCTURE_CHANGE',
          `项目微调不能新增阶段 ${p.stageId}（阶段集合由全局/团队组装，F-1000b）`,
        );
      }
      if (p.libraryRef !== undefined && p.libraryRef !== s.libraryRef) {
        throw new ConfigError(
          'PROJECT_STRUCTURE_CHANGE',
          `项目微调不能改变阶段 ${p.stageId} 的库引用`,
        );
      }
      if (p.dependsOn !== undefined && JSON.stringify(p.dependsOn) !== JSON.stringify(s.dependsOn)) {
        throw new ConfigError(
          'PROJECT_STRUCTURE_CHANGE',
          `项目微调不能改变阶段 ${p.stageId} 的依赖边（dependsOn）`,
        );
      }
      const libDef = STAGE_LIBRARY[s.libraryRef];
      if (libDef !== undefined && libDef.mandatory && (p.optional === true || p.mode === 'skip')) {
        throw new ConfigError(
          'PROJECT_STRUCTURE_CHANGE',
          `项目微调不能跳过必做阶段 ${p.stageId}（${libDef.name}）：仅可选阶段可启用/跳过`,
        );
      }
    }
  }
}

/** 工厂：构造 ConfigService（组合根/单测统一入口） */
export function createConfigService(options: ConfigServiceImplOptions): ConfigService {
  return new ConfigServiceImpl(options);
}
