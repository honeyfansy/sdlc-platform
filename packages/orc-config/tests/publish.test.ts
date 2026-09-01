/**
 * F-1004 版本化发布：draft→in-review→active；不可从 draft 直接 active；旧 active 转 superseded。
 */
import { describe, it, expect } from 'vitest';
import { canonicalTemplate, dep, expectConfigError, makeService, node } from './helpers.js';

describe('F-1004 发布状态流转', () => {
  it('draft → in-review → active，逐步推进', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    await repository.save(t);

    const r1 = await service.publish(t);
    expect(r1.ok).toBe(true);
    expect(r1.version).toBe('v1.0.0');
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('in-review');

    const r2 = await service.publish({ ...t, status: 'in-review' });
    expect(r2.ok).toBe(true);
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('active');
  });

  it('不可从 draft 直接 active（一次 publish 只推进一档）', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    await repository.save(t);
    const r = await service.publish(t);
    expect(r.ok).toBe(true);
    // 一次 publish 后是 in-review，绝不是 active
    expect((await repository.get('team/x', 'v1.0.0'))!.status).not.toBe('active');
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('in-review');
  });

  it('新版本发布为 active 后，旧 active 版本转 superseded', async () => {
    const { repository, service } = makeService();
    const v1 = canonicalTemplate('team/x', 'v1.0.0', 'active');
    await repository.save(v1);
    const v2 = canonicalTemplate('team/x', 'v1.1.0', 'draft');
    await repository.save(v2);

    await service.publish(v2); // v1.1.0 → in-review
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('active'); // 旧版仍是 active
    await service.publish({ ...v2, status: 'in-review' }); // v1.1.0 → active
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('superseded');
    expect((await repository.get('team/x', 'v1.1.0'))!.status).toBe('active');
  });

  it('已 active 模板不可重复发布', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'active');
    await repository.save(t);
    const err = await expectConfigError(service.publish(t), 'INVALID_TRANSITION');
    expect(err.message).toContain('active');
  });

  it('superseded 模板不可再发布', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'superseded');
    await repository.save(t);
    await expectConfigError(service.publish(t), 'INVALID_TRANSITION');
  });

  it('in-review 模板校验不过（含环）→ 不允许 active，状态保持 in-review', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'in-review');
    t.nodes = [node('a', 'requirement', [dep('b')]), node('b', 'architecture', [dep('a')])]; // 环
    await repository.save(t);
    const err = await expectConfigError(service.publish(t), 'VALIDATION_FAILED');
    expect(err.message).toContain('依赖环');
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('in-review');
  });

  it('draft→in-review 不触发 F-1005（校验是 active 的前置门禁）', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    t.nodes = [node('a', 'requirement', [dep('b')]), node('b', 'architecture', [dep('a')])]; // 环，但 draft 可提交评审
    await repository.save(t);
    const r = await service.publish(t);
    expect(r.ok).toBe(true);
    expect((await repository.get('team/x', 'v1.0.0'))!.status).toBe('in-review');
  });

  it('未保存的模板不可发布', async () => {
    const { service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    await expectConfigError(service.publish(t), 'TEMPLATE_NOT_FOUND');
  });

  it('publish 保存调用方内容（changelog 随版本生效）', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'in-review');
    await repository.save(t);
    const withNote = { ...t, changelog: '补测试准备可选语义' };
    await service.publish(withNote);
    expect((await repository.get('team/x', 'v1.0.0'))!.changelog).toBe('补测试准备可选语义');
  });
});
