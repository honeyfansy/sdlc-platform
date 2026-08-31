/**
 * TemplateRepository.delete（F-1004 版本行物理删除）：内存实现 + 服务层联动（删后不可发布）。
 */
import { describe, expect, it } from 'vitest';
import { canonicalTemplate, expectConfigError, makeService } from './helpers.js';

describe('InMemoryTemplateRepository.delete', () => {
  it('删除指定 id@version 后 get 返回 undefined，同 id 其他版本不受影响', async () => {
    const { repository } = makeService();
    const v1 = canonicalTemplate('team/x', 'v1.0.0', 'active');
    const v2 = canonicalTemplate('team/x', 'v1.1.0', 'draft');
    await repository.save(v1);
    await repository.save(v2);

    await repository.delete('team/x', 'v1.0.0');

    expect(await repository.get('team/x', 'v1.0.0')).toBeUndefined();
    expect((await repository.get('team/x', 'v1.1.0'))!.status).toBe('draft');
    const remaining = await repository.list('team/x');
    expect(remaining.map((t) => t.version)).toEqual(['v1.1.0']);
  });

  it('删除不存在的 id@version 静默成功（幂等），不抛错', async () => {
    const { repository } = makeService();
    await expect(repository.delete('team/ghost', 'v9.9.9')).resolves.toBeUndefined();
  });

  it('删除其他 id 的版本不影响目标 id', async () => {
    const { repository } = makeService();
    const a = canonicalTemplate('team/a', 'v1.0.0');
    const b = canonicalTemplate('team/b', 'v1.0.0');
    await repository.save(a);
    await repository.save(b);

    await repository.delete('team/b', 'v1.0.0');

    expect(await repository.get('team/a', 'v1.0.0')).toBeDefined();
    expect(await repository.get('team/b', 'v1.0.0')).toBeUndefined();
  });

  it('删后 publish 报 TEMPLATE_NOT_FOUND（发布前需先保存）', async () => {
    const { repository, service } = makeService();
    const t = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    await repository.save(t);
    await repository.delete('team/x', 'v1.0.0');

    await expectConfigError(service.publish(t), 'TEMPLATE_NOT_FOUND');
  });
});
