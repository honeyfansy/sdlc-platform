/**
 * F-1001/F-1002/F-1003 三层配置合并：常规配置就近覆盖 + 门禁只严不松 + 快照锁定。
 */
import { describe, it, expect } from 'vitest';
import type { FlowTemplate, StageConfigOverride, StageNode } from '@dlc/contracts';
import { getDefaultGlobalTemplate } from '../src/stage-library.js';
import { canonicalTemplate, dep, expectConfigError, makeService, node, cfg } from './helpers.js';

const GLOBAL_ID = 'global/dlc-default';
const TEAM_ID = 'team/qa/web-dlc';
const TEAM_VERSION = 'v1.0.0';

/** 全局底线模板（canonical 节点 + 指定节点 config 覆盖） */
function globalTpl(nodeCfg: Record<string, StageConfigOverride> = {}, version = 'v1.0.0'): FlowTemplate {
  return {
    id: GLOBAL_ID,
    version,
    name: '全局默认流程',
    scope: 'global',
    status: 'active',
    nodes: getDefaultGlobalTemplate().nodes.map((n) =>
      nodeCfg[n.stageId] !== undefined ? { ...n, config: nodeCfg[n.stageId] } : n,
    ),
  };
}

/** 团队组装模板（canonical 节点 + 指定节点 config 覆盖） */
function teamTpl(
  nodeCfg: Record<string, StageConfigOverride> = {},
  version = TEAM_VERSION,
  status: FlowTemplate['status'] = 'active',
): FlowTemplate {
  const base = canonicalTemplate(TEAM_ID, version, status);
  return {
    ...base,
    nodes: base.nodes.map((n) =>
      nodeCfg[n.stageId] !== undefined ? { ...n, config: nodeCfg[n.stageId] } : n,
    ),
  };
}

async function setup(opts: {
  globalCfg?: Record<string, StageConfigOverride>;
  teamCfg?: Record<string, StageConfigOverride>;
  teamStatus?: FlowTemplate['status'];
  extra?: FlowTemplate[];
} = {}) {
  const { repository, service } = makeService();
  if (opts.globalCfg !== undefined) await repository.save(globalTpl(opts.globalCfg));
  await repository.save(teamTpl(opts.teamCfg ?? {}, TEAM_VERSION, opts.teamStatus ?? 'active'));
  for (const t of opts.extra ?? []) await repository.save(t);
  return { repository, service };
}

function mergeInput(projectOverrides?: { nodes?: StageNode[] }) {
  return {
    projectId: 'pkg-001',
    templateRef: { id: TEAM_ID, version: TEAM_VERSION },
    projectOverrides,
  };
}

/** 项目微调节点：复用结构（libraryRef/dependsOn），只带要改的字段（启用/跳过/轻量参数） */
function projNode(
  structural: FlowTemplate,
  stageId: string,
  extra: Partial<Pick<StageNode, 'optional' | 'mode' | 'config'>> = {},
): StageNode {
  const s = structural.nodes.find((n) => n.stageId === stageId);
  if (s === undefined) throw new Error(`projNode: 结构模板缺阶段 ${stageId}`);
  return { stageId, libraryRef: s.libraryRef, dependsOn: s.dependsOn, ...extra };
}

describe('F-1001 三层合并：常规配置就近覆盖（project>team>global>阶段库）', () => {
  it('产物类型 project 覆盖 team；提示词 team 覆盖 global；人工把关 global 兜底', async () => {
    const { service } = await setup({
      globalCfg: {
        requirement: cfg({
          artifactTypes: ['req-doc'],
          promptRef: 'prompt/global-req',
          humanGate: { enabled: true, reviewerRoles: ['pm'] },
        }),
      },
      teamCfg: { requirement: cfg({ promptRef: 'prompt/team-req' }) },
    });
    const snapshot = await service.mergeAndLock(
      mergeInput({ nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'requirement', { config: cfg({ artifactTypes: ['req-doc', 'brief'] }) })] }),
    );
    const sc = snapshot.stageConfigs['requirement'];
    expect(sc).toBeDefined();
    // 产物类型在快照节点 config（StageConfigOverride.artifactTypes），StageConfig 不承载（接缝类型限制）
    expect(snapshot.nodes.find((n) => n.stageId === 'requirement')?.config?.artifactTypes).toEqual([
      'req-doc',
      'brief',
    ]); // project 就近
    expect(sc.promptRef).toBe('prompt/team-req'); // project 未覆盖 → team
    expect(sc.humanGate).toEqual({ enabled: true, reviewerRoles: ['pm'] }); // team/project 未覆盖 → global
  });

  it('未覆盖字段回退阶段库默认（提示词/人工把关/产物类型）', async () => {
    const { service } = await setup(); // 无任何覆盖
    const snapshot = await service.mergeAndLock(mergeInput());
    const dev = snapshot.stageConfigs['develop'];
    expect(dev.promptRef).toBe('prompt/dev');
    expect(dev.humanGate).toEqual({ enabled: false, nodes: ['dev-verify'] });
    expect(snapshot.nodes.find((n) => n.stageId === 'develop')?.config?.artifactTypes).toEqual(['code']);
  });

  it('项目微调可启用/跳过可选阶段（test-prep mode=skip），不可动必做阶段', async () => {
    const { service } = await setup();
    const snapshot = await service.mergeAndLock(
      mergeInput({ nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'test-strategy', { mode: 'skip' })] }),
    );
    expect(snapshot.nodes.find((n) => n.stageId === 'test-strategy')?.mode).toBe('skip');

    await expectConfigError(
      service.mergeAndLock(
        mergeInput({ nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'test-case', { mode: 'skip' })] }),
      ),
      'PROJECT_STRUCTURE_CHANGE',
    );
  });
});

describe('F-1002 门禁只严不松', () => {
  it('L2 规则取并集：阶段库默认 ∪ 全局 ∪ 团队 ∪ 项目，只增不减', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ gates: { l2: { rules: ['base-rule'] } } }) },
      teamCfg: { develop: cfg({ gates: { l2: { rules: ['team-rule'] } } }) },
    });
    const snapshot = await service.mergeAndLock(
      mergeInput({ nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'develop', { config: cfg({ gates: { l2: { rules: ['proj-rule'] } } }) })] }),
    );
    const gates = snapshot.stageConfigs['develop']!.gates;
    expect(gates).toHaveLength(1);
    expect(gates[0]!.l2?.rules).toEqual(['required-artifact-types:code', 'base-rule', 'team-rule', 'proj-rule']);
  });

  it('L3 shadow→block 升级允许（evaluatorRef 就近覆盖）', async () => {
    const { service } = await setup({
      teamCfg: { develop: cfg({ gates: { l3: { evaluatorRef: 'evaluator/dev-l3', mode: 'block' } } }) },
    });
    const snapshot = await service.mergeAndLock(mergeInput());
    const gates = snapshot.stageConfigs['develop']!.gates;
    expect(gates[0]!.l3).toEqual({ evaluatorRef: 'evaluator/dev-l3', mode: 'block' });
  });

  it('L3 block→shadow 降严被拒绝（项目试图放松全局底线）', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ gates: { l3: { evaluatorRef: 'evaluator/dev-l3', mode: 'block' } } }) },
      teamCfg: { develop: cfg({ gates: { l3: { evaluatorRef: 'evaluator/dev-l3', mode: 'shadow' } } }) },
    });
    const err = await expectConfigError(service.mergeAndLock(mergeInput()), 'GATE_RELAXATION');
    expect(err.message).toContain('shadow');
  });

  it('L1 schema 替换被拒绝（L1 为全局底线，加严请走 L2 规则）', async () => {
    const { service } = await setup({
      globalCfg: { requirement: cfg({ gates: { l1: { schema: 'schema/req-global' } } }) },
      teamCfg: { requirement: cfg({ gates: { l1: { schema: 'schema/req-team' } } }) },
    });
    const err = await expectConfigError(service.mergeAndLock(mergeInput()), 'GATE_RELAXATION');
    expect(err.message).toContain('schema/req-global');
  });

  it('全局模板可设定自己的 L1 schema（底线制定者替换阶段库默认被允许）', async () => {
    const { service } = await setup({
      globalCfg: { requirement: cfg({ gates: { l1: { schema: 'schema/req-v2' } } }) },
    });
    const snapshot = await service.mergeAndLock(mergeInput());
    expect(snapshot.stageConfigs['requirement']!.gates[0]!.l1?.schema).toBe('schema/req-v2');
  });

  it('项目无法用空 L2 规则数组放松全局底线（并集语义天然只增不减）', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ gates: { l2: { rules: ['base-rule'] } } }) },
    });
    const snapshot = await service.mergeAndLock(
      mergeInput({ nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'develop', { config: cfg({ gates: { l2: { rules: [] } } }) })] }),
    );
    const rules = snapshot.stageConfigs['develop']!.gates[0]!.l2?.rules ?? [];
    expect(rules).toContain('required-artifact-types:code');
    expect(rules).toContain('base-rule');
  });
});

describe('F-1000b 项目微调边界', () => {
  it('项目不能新增阶段', async () => {
    const { service } = await setup();
    const err = await expectConfigError(
      service.mergeAndLock(mergeInput({ nodes: [node('bogus', 'document', [dep('prepare')])] })),
      'PROJECT_STRUCTURE_CHANGE',
    );
    expect(err.message).toContain('bogus');
  });

  it('项目不能改变依赖边（dependsOn）', async () => {
    const { service } = await setup();
    await expectConfigError(
      service.mergeAndLock(mergeInput({ nodes: [node('requirement', 'requirement', [dep('architecture')])] })),
      'PROJECT_STRUCTURE_CHANGE',
    );
  });

  it('项目不能改变阶段库引用', async () => {
    const { service } = await setup();
    await expectConfigError(
      service.mergeAndLock(mergeInput({ nodes: [node('requirement', 'architecture', [dep('prepare')])] })),
      'PROJECT_STRUCTURE_CHANGE',
    );
  });
});

describe('mergeAndLock 前置条件与快照锁定', () => {
  it('引用模板不存在 → TEMPLATE_NOT_FOUND', async () => {
    const { service } = makeService();
    await expectConfigError(
      service.mergeAndLock({ projectId: 'pkg-001', templateRef: { id: TEAM_ID, version: 'v9.9.9' } }),
      'TEMPLATE_NOT_FOUND',
    );
  });

  it('引用模板非 active → TEMPLATE_NOT_ACTIVE（draft 不可被项目引用）', async () => {
    const { service } = await setup({ teamStatus: 'draft' });
    await expectConfigError(service.mergeAndLock(mergeInput()), 'TEMPLATE_NOT_ACTIVE');
  });

  it('快照锁定 templateRef 版本，且每个 StageConfig.templateRef 一致（运行期零漂移）', async () => {
    const { service } = await setup();
    const snapshot = await service.mergeAndLock(mergeInput());
    expect(snapshot.templateRef).toEqual({ id: TEAM_ID, version: TEAM_VERSION });
    for (const sc of Object.values(snapshot.stageConfigs)) {
      expect(sc.templateRef).toEqual({ id: TEAM_ID, version: TEAM_VERSION });
    }
  });

  it('仓库无全局模板时回退内置默认全局模板（阶段库默认即底线）', async () => {
    const { service } = await setup(); // 未存 global 模板
    const snapshot = await service.mergeAndLock(mergeInput());
    expect(snapshot.nodes.map((n) => n.stageId)).toHaveLength(8);
    const dev = snapshot.stageConfigs['develop']!;
    expect(dev.gates[0]!.l3).toEqual({ evaluatorRef: 'evaluator/dev-l3', mode: 'shadow' });
    expect(dev.promptRef).toBe('prompt/dev');
  });

  it('引用模板本身为 global scope 时直接作为基线（团队层缺席）', async () => {
    const { repository, service } = makeService();
    await repository.save(globalTpl({ requirement: cfg({ gates: { l2: { rules: ['global-l2'] } } }) }));
    const snapshot = await service.mergeAndLock({
      projectId: 'pkg-002',
      templateRef: { id: GLOBAL_ID, version: 'v1.0.0' },
    });
    expect(snapshot.nodes.map((n) => n.stageId)).toHaveLength(8);
    const reqGates = snapshot.stageConfigs['requirement']!.gates[0]!;
    expect(reqGates.l2?.rules).toEqual(['global-l2']); // requirement 阶段库无 L2（矛盾检测待实现），只剩 global-l2
  });

  it('库外 libraryRef 被拒绝（F-1000a：团队只组装不新建）', async () => {
    const { repository, service } = makeService();
    await repository.save(
      globalTpl(),
    );
    const bad = canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active');
    bad.nodes = bad.nodes.map((n) =>
      n.stageId === 'develop' ? { ...n, libraryRef: 'custom-stage' as StageNode['libraryRef'] } : n,
    );
    await repository.save(bad);
    await expectConfigError(service.mergeAndLock(mergeInput()), 'INVALID_LIBRARY_REF');
  });
});

describe('F-1002 精神扩展：humanGate.tier 只严不松（boundary>conditional>auto）', () => {
  it('tier 取所有层 strictness 最大档（global auto → project boundary = boundary）', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ humanGate: { enabled: true, tier: 'auto' } }) },
    });
    const snapshot = await service.mergeAndLock(
      mergeInput({
        nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'develop', { config: cfg({ humanGate: { enabled: true, tier: 'boundary' } }) })],
      }),
    );
    expect(snapshot.stageConfigs['develop']!.humanGate!.tier).toBe('boundary');
  });

  it('上层降严（global boundary → project auto）被拒绝：保持 boundary', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ humanGate: { enabled: true, tier: 'boundary' } }) },
    });
    const snapshot = await service.mergeAndLock(
      mergeInput({
        nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'develop', { config: cfg({ humanGate: { enabled: true, tier: 'auto' } }) })],
      }),
    );
    expect(snapshot.stageConfigs['develop']!.humanGate!.tier).toBe('boundary'); // 只严不松
  });

  it('conditional 覆盖 auto（升级），boundary 覆盖 conditional（升级）', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ humanGate: { enabled: true, tier: 'auto' } }) },
      teamCfg: { develop: cfg({ humanGate: { enabled: true, tier: 'conditional' } }) },
    });
    const snapshot = await service.mergeAndLock(mergeInput());
    expect(snapshot.stageConfigs['develop']!.humanGate!.tier).toBe('conditional');
  });

  it('未配置 tier 的常规字段仍就近覆盖（reviewerRoles project 覆盖 global）', async () => {
    const { service } = await setup({
      globalCfg: { develop: cfg({ humanGate: { enabled: true, tier: 'boundary', reviewerRoles: ['pm'] } }) },
    });
    const snapshot = await service.mergeAndLock(
      mergeInput({
        nodes: [projNode(canonicalTemplate(TEAM_ID, TEAM_VERSION, 'active'), 'develop', { config: cfg({ humanGate: { enabled: true, reviewerRoles: ['tech-lead'] } }) })],
      }),
    );
    const hg = snapshot.stageConfigs['develop']!.humanGate!;
    expect(hg.tier).toBe('boundary'); // tier 未在 project 层声明 → 保留 global
    expect(hg.reviewerRoles).toEqual(['tech-lead']); // 常规字段就近覆盖
  });
});
