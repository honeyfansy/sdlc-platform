/**
 * resolveStageConfig（I-19）与全链路（publish→mergeAndLock→resolveStageConfig）。
 */
import { describe, it, expect } from 'vitest';
import type { ConfigService } from '@dlc/contracts-internal';
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import { canonicalTemplate, cfg, expectConfigError, makeService } from './helpers.js';
import { ConfigServiceImpl } from '../src/config-service.js';

/** 项目微调节点：复用结构（libraryRef/dependsOn），只带要改的字段 */
function projNode(
  structural: FlowTemplate,
  stageId: string,
  extra: Partial<Pick<StageNode, 'optional' | 'mode' | 'config'>> = {},
): StageNode {
  const s = structural.nodes.find((n) => n.stageId === stageId);
  if (s === undefined) throw new Error(`projNode: 结构模板缺阶段 ${stageId}`);
  return { stageId, libraryRef: s.libraryRef, dependsOn: s.dependsOn, ...extra };
}

describe('resolveStageConfig（I-19）', () => {
  it('从快照解析某 stageId 的合并后 StageConfig（templateRef 锁定）', async () => {
    const { repository, service } = makeService();
    await repository.save(canonicalTemplate('team/x', 'v1.0.0', 'active'));
    const snapshot = await service.mergeAndLock({
      projectId: 'pkg-001',
      templateRef: { id: 'team/x', version: 'v1.0.0' },
      projectOverrides: {
        nodes: [projNode(canonicalTemplate('team/x', 'v1.0.0', 'active'), 'req', { config: cfg({ promptRef: 'prompt/proj-req' }) })],
      },
    });

    const reqConfig = await service.resolveStageConfig({ snapshot, stageId: 'req' });
    expect(reqConfig.templateRef).toEqual({ id: 'team/x', version: 'v1.0.0' });
    expect(reqConfig.promptRef).toBe('prompt/proj-req');
    expect(reqConfig.gates[0]!.l1?.schema).toBe('schema/req'); // 阶段库底线
    expect(reqConfig.gates[0]!.l2).toBeUndefined(); // req 阶段 L2 矛盾检测待实现（I1 收敛为仅 L1 + 人工 Gate）

    const devConfig = await service.resolveStageConfig({ snapshot, stageId: 'dev' });
    expect(devConfig.gates[0]!.l3).toEqual({ evaluatorRef: 'evaluator/dev-l3', mode: 'shadow' });
  });

  it('快照中不存在的 stageId → STAGE_NOT_FOUND', async () => {
    const { repository, service } = makeService();
    await repository.save(canonicalTemplate('team/x', 'v1.0.0', 'active'));
    const snapshot = await service.mergeAndLock({
      projectId: 'pkg-001',
      templateRef: { id: 'team/x', version: 'v1.0.0' },
    });
    await expectConfigError(service.resolveStageConfig({ snapshot, stageId: 'not-a-stage' }), 'STAGE_NOT_FOUND');
  });

  it('resolveStageConfig 与快照 stageConfigs 内容一致', async () => {
    const { repository, service } = makeService();
    await repository.save(canonicalTemplate('team/x', 'v1.0.0', 'active'));
    const snapshot = await service.mergeAndLock({
      projectId: 'pkg-001',
      templateRef: { id: 'team/x', version: 'v1.0.0' },
    });
    const resolved = await service.resolveStageConfig({ snapshot, stageId: 'test' });
    expect(resolved).toEqual(snapshot.stageConfigs['test']);
  });
});

describe('全链路：publish → mergeAndLock → resolveStageConfig', () => {
  it('团队模板经评审发布为 active 后，项目引用并解析出合并配置', async () => {
    const { repository, service } = makeService();

    // 1. 团队组装 draft → 提交评审 → 生效（校验通过）
    const draft = canonicalTemplate('team/qa/web-dlc', 'v1.0.0', 'draft');
    await repository.save(draft);
    await service.publish(draft); // → in-review
    await service.publish({ ...draft, status: 'in-review' }); // → active

    // 2. 项目实例化：锁定快照
    const snapshot = await service.mergeAndLock({
      projectId: 'pkg-001',
      templateRef: { id: 'team/qa/web-dlc', version: 'v1.0.0' },
    });
    expect(snapshot.templateRef).toEqual({ id: 'team/qa/web-dlc', version: 'v1.0.0' });

    // 3. 下发：resolveStageConfig
    const docConfig = await service.resolveStageConfig({ snapshot, stageId: 'doc' });
    expect(docConfig.templateRef.version).toBe('v1.0.0');
    expect(docConfig.humanGate).toEqual({ enabled: false, nodes: ['doc-archive'] });
  });
});

describe('接缝一致性', () => {
  it('ConfigServiceImpl 显式实现 ConfigService 接缝（结构兼容）', () => {
    const { service } = makeService();
    const asSeam: ConfigService = service;
    expect(asSeam).toBeDefined();
    expect(service).toBeInstanceOf(ConfigServiceImpl);
    // 四个方法签名都在
    expect(typeof (service as ConfigService).mergeAndLock).toBe('function');
    expect(typeof (service as ConfigService).validate).toBe('function');
    expect(typeof (service as ConfigService).publish).toBe('function');
    expect(typeof (service as ConfigService).resolveStageConfig).toBe('function');
  });
});
