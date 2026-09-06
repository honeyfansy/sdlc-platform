/**
 * agent-profile 路由冒烟：目录种子 + 解析回落全局默认。
 */
import { describe, expect, it } from 'vitest';
import { assemble, buildApp, MockToolExecutor } from '../src/index.js';

describe('agent-profile routes', () => {
  it('GET /api/v1/agent-profiles 返回种子 2 个 profile', async () => {
    const runtime = await assemble({ toolExecutor: new MockToolExecutor({}) });
    const app = await buildApp(runtime);
    const res = await app.inject({ method: 'GET', url: '/api/v1/agent-profiles' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(2);
    expect(body.map((p: { profileId: string }) => p.profileId)).toContain('openhands-deepseek-v4-pro');
    expect(body.map((p: { profileId: string }) => p.profileId)).toContain('openhands-deepseek-v4-flash');
  });

  it('GET /api/v1/agent-profile/resolve 未知项目 → 回落全局默认', async () => {
    const runtime = await assemble({ toolExecutor: new MockToolExecutor({}) });
    const app = await buildApp(runtime);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/agent-profile/resolve?projectId=nope&stageId=develop',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      profileId: 'openhands-deepseek-v4-pro',
      agentId: 'openhands',
      modelId: 'openai/deepseek-v4-pro#oai',
    });
  });
});
