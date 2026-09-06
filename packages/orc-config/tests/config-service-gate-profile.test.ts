import { describe, it, expect } from 'vitest';
import type { GateProfile } from '../src/gate-profile.js';
import { InMemoryGateProfileBindingRepository, InMemoryGateProfileRepository } from '../src/gate-profile.js';
import { canonicalTemplate, expectConfigError, makeService, node, cfg, makeTemplate } from './helpers.js';

function profile(id: string, version: string, rules: string[]): GateProfile {
  return { id, version, name: `${id}@${version}`, scope: 'platform', gates: { l2: { rules } } };
}

async function setup() {
  const profileRepository = new InMemoryGateProfileRepository();
  const bindingRepository = new InMemoryGateProfileBindingRepository();
  const { repository, service } = makeService({ profileRepository, bindingRepository });
  await repository.save(canonicalTemplate('team/x', 'v1.0.0', 'active'));
  return { repository, service, profileRepository, bindingRepository };
}

describe('mergeAndLock：门禁配置单元（profile）绑定展开', () => {
  it('绑定 profile（缺省版本=最新）→ 该阶段 gates 展开为 profile 门禁；其它阶段不变', async () => {
    const { service, profileRepository, bindingRepository } = await setup();
    await profileRepository.save(profile('req-standard', 'v1.0.0', ['required-artifact-types:req-doc', 'checksum-present']));
    await profileRepository.save(profile('req-standard', 'v1.1.0', ['required-artifact-types:req-doc', 'checksum-present', 'based-on-key:req']));
    await bindingRepository.save({ templateId: 'team/x', templateVersion: 'v1.0.0', stageId: 'requirement', profileId: 'req-standard' });

    const snapshot = await service.mergeAndLock({
      projectId: 'p1',
      templateRef: { id: 'team/x', version: 'v1.0.0' },
    });
    const req = await service.resolveStageConfig({ snapshot, stageId: 'requirement' });
    // 最新 v1.1.0 生效（含 based-on-key:req）
    expect(req.gates).toHaveLength(1);
    expect(req.gates[0]!.l2?.rules).toEqual([
      'required-artifact-types:req-doc',
      'checksum-present',
      'based-on-key:req',
    ]);

    // develop 阶段走阶段库默认，不受 binding 影响
    const dev = await service.resolveStageConfig({ snapshot, stageId: 'develop' });
    expect(dev.gates[0]!.l2?.rules).toEqual(['required-artifact-types:code']);
  });

  it('绑定锁定版本 profileVersion → 只取该版本', async () => {
    const { service, profileRepository, bindingRepository } = await setup();
    await profileRepository.save(profile('req-standard', 'v1.0.0', ['required-artifact-types:req-doc']));
    await profileRepository.save(profile('req-standard', 'v1.1.0', ['required-artifact-types:req-doc', 'based-on-key:req']));
    await bindingRepository.save({
      templateId: 'team/x',
      templateVersion: 'v1.0.0',
      stageId: 'requirement',
      profileId: 'req-standard',
      profileVersion: 'v1.0.0',
    });

    const snapshot = await service.mergeAndLock({ projectId: 'p1', templateRef: { id: 'team/x', version: 'v1.0.0' } });
    const req = await service.resolveStageConfig({ snapshot, stageId: 'requirement' });
    expect(req.gates[0]!.l2?.rules).toEqual(['required-artifact-types:req-doc']);
  });

  it('profile 门禁与模板节点内联 gates 只严不松并集', async () => {
    const { repository, service, profileRepository, bindingRepository } = await setup();
    await profileRepository.save(profile('req-standard', 'v1.0.0', ['required-artifact-types:req-doc', 'checksum-present']));
    await bindingRepository.save({ templateId: 'team/x', templateVersion: 'v1.1.0', stageId: 'requirement', profileId: 'req-standard' });

    // 覆盖 requirement 节点内联 gates 加 drift-check（与 profile 并集）
    await repository.save(
      makeTemplate({
        id: 'team/x',
        version: 'v1.1.0',
        scope: 'team',
        status: 'active',
        nodes: [
          node('prepare', 'prepare'),
          node('requirement', 'requirement', [{ nodeId: 'prepare', waitFor: 'all' }], {
            config: cfg({ gates: { l2: { rules: ['drift-check'] } } }),
          }),
        ],
      }),
    );
    const snapshot = await service.mergeAndLock({ projectId: 'p1', templateRef: { id: 'team/x', version: 'v1.1.0' } });
    const req = await service.resolveStageConfig({ snapshot, stageId: 'requirement' });
    expect(req.gates[0]!.l2?.rules).toEqual(
      expect.arrayContaining(['required-artifact-types:req-doc', 'checksum-present', 'drift-check']),
    );
  });

  it('profile 不存在 → PROFILE_NOT_FOUND', async () => {
    const { service, bindingRepository } = await setup();
    await bindingRepository.save({ templateId: 'team/x', templateVersion: 'v1.0.0', stageId: 'requirement', profileId: 'no-such' });
    await expectConfigError(
      service.mergeAndLock({ projectId: 'p1', templateRef: { id: 'team/x', version: 'v1.0.0' } }),
      'PROFILE_NOT_FOUND',
    );
  });

  it('有绑定仓储但缺 profile 仓储 → PROFILE_REPOSITORY_UNAVAILABLE', async () => {
    const bindingRepository = new InMemoryGateProfileBindingRepository();
    const { repository, service } = makeService({ bindingRepository });
    await repository.save(canonicalTemplate('team/x', 'v1.0.0', 'active'));
    await bindingRepository.save({ templateId: 'team/x', templateVersion: 'v1.0.0', stageId: 'requirement', profileId: 'req-standard' });
    await expectConfigError(
      service.mergeAndLock({ projectId: 'p1', templateRef: { id: 'team/x', version: 'v1.0.0' } }),
      'PROFILE_REPOSITORY_UNAVAILABLE',
    );
  });

  it('未注入绑定仓储 → 行为与旧版一致（人机阶段 gates 为空）', async () => {
    const { repository, service } = makeService();
    await repository.save(canonicalTemplate('team/x', 'v1.0.0', 'active'));
    const snapshot = await service.mergeAndLock({ projectId: 'p1', templateRef: { id: 'team/x', version: 'v1.0.0' } });
    const req = await service.resolveStageConfig({ snapshot, stageId: 'requirement' });
    expect(req.gates).toHaveLength(0);
  });
});
