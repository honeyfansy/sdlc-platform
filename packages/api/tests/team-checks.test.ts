/**
 * ADR-014 D3-3：团队可写追加检查项（TeamCheckService + 只读超时沙箱 + HookRuntime 接线）。
 */
import { describe, expect, it } from 'vitest';
import { InMemoryHookRuntime } from '../src/hook-runtime.js';
import { TeamCheckService, runTeamCheckInSandbox } from '../src/team-checks.js';

const INPUT = { stageId: 'develop', artifacts: ['artifact://a/1'], source: 'const x = 1' };

describe('ADR-014 D3-3 团队检查项沙箱执行', () => {
  it('退出码 0 → 无 finding', async () => {
    const result = await runTeamCheckInSandbox(
      {
        id: 'team:ok',
        stageId: 'develop',
        runtime: 'node',
        script: "import fs from 'node:fs'; const m = JSON.parse(fs.readFileSync(process.env.DLC_MATERIALS, 'utf8')); if (m.stageId !== 'develop') process.exit(1);",
      },
      INPUT,
    );
    expect(result.findings).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it('退出码非 0 → stdout/stderr 行转为带 id 前缀的 findings', async () => {
    const result = await runTeamCheckInSandbox(
      {
        id: 'team:changelog',
        stageId: 'develop',
        runtime: 'node',
        script: "console.log('缺少 CHANGELOG 条目'); console.error('详情见 CONTRIBUTING.md'); process.exit(1);",
      },
      INPUT,
    );
    expect(result.exitCode).toBe(1);
    expect(result.findings).toEqual([
      'team:changelog: 缺少 CHANGELOG 条目',
      'team:changelog: 详情见 CONTRIBUTING.md',
    ]);
  });

  it('超时 → 终止进程并产出超时 finding', async () => {
    const started = Date.now();
    const result = await runTeamCheckInSandbox(
      {
        id: 'team:slow',
        stageId: 'develop',
        runtime: 'node',
        timeoutMs: 200,
        script: 'setTimeout(() => {}, 5000);',
      },
      INPUT,
    );
    expect(result.timedOut).toBe(true);
    expect(result.findings[0]).toContain('team:slow: 执行超时');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('沙箱只读：脚本无法在 work/ 落盘 → 失败并出 finding', async () => {
    const result = await runTeamCheckInSandbox(
      {
        id: 'team:readonly',
        stageId: 'develop',
        runtime: 'node',
        script: "import fs from 'node:fs'; try { fs.writeFileSync('probe.txt', 'x'); process.exit(0); } catch (e) { console.log('write blocked'); process.exit(1); }",
      },
      INPUT,
    );
    expect(result.exitCode).toBe(1);
    expect(result.findings).toEqual(['team:readonly: write blocked']);
  });
});

describe('ADR-014 D3-3 TeamCheckService 与 HookRuntime 接线', () => {
  it('保存即注册 hook，post 执行产出 findings；阶段不匹配时不执行', async () => {
    const runtime = new InMemoryHookRuntime();
    const service = new TeamCheckService(runtime);
    service.save({
      id: 'team:changelog',
      stageId: 'develop',
      runtime: 'node',
      script: "console.log('缺少 CHANGELOG 条目'); process.exit(1);",
    });
    expect(runtime.list().some((h) => h.id === 'team:changelog')).toBe(true);

    const hit = await runtime.runHooks('post', 'develop', { artifacts: ['a'], hookIds: ['team:changelog'] });
    expect(hit.ok).toBe(true);
    expect(hit.violations).toEqual([]);
    expect(hit.findings).toEqual(['team:changelog: 缺少 CHANGELOG 条目']);

    const miss = await runtime.runHooks('post', 'requirement', { artifacts: ['a'], hookIds: ['team:changelog'] });
    expect(miss.findings).toBeUndefined();
  });

  it('校验非法 id / runtime 抛 400；删除即注销 hook', () => {
    const runtime = new InMemoryHookRuntime();
    const service = new TeamCheckService(runtime);
    expect(() => service.save({ id: 'lint:fake', stageId: 'develop', runtime: 'node', script: 'x' })).toThrow(/team:/);
    expect(() => service.save({ id: 'team:x', stageId: 'develop', runtime: 'ruby', script: 'x' })).toThrow(/runtime/);
    service.save({ id: 'team:x', stageId: '*', runtime: 'shell', script: 'exit 0' });
    expect(service.remove('team:x')).toBe(true);
    expect(runtime.list().some((h) => h.id === 'team:x')).toBe(false);
    expect(service.remove('team:x')).toBe(false);
  });
});
