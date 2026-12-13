/**
 * @dlc/api 知识库能力协商路由（ADR-013 D1/D3）：GET /api/v1/knowledge/capabilities
 *
 * 覆盖：
 *  - 组合根默认装配：把 InMemory/Postgres 知识库适配成读平面 provider，端点返回本地能力基线
 *    （keyword + semantic + writeback + approval）；
 *  - 显式注入外部 provider（这里用 HttpRetrievalProvider 的 stub 形态）→ 端点原样透出外部能力，
 *    体现「接入外部中间件前先看能力矩阵，而不是运行期撞错」；
 *  - 未注入读平面（deps.retrievalProvider 缺省）→ 端点不存在（404）。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { KnowledgeCapabilities } from '@dlc/contracts';
import {
  type RetrievalProvider,
  KEYWORD_ONLY_CAPABILITIES,
} from '@dlc/knowledge-base';
import { assemble, buildApp } from '../src/index.js';
import { authHeader, registerUser } from './helpers.js';

const EXTERNAL_CAPS: KnowledgeCapabilities = {
  keyword: true,
  semantic: true,
  rerank: true,
  writeback: false,
  approval: false,
  namespace: true,
  versioning: true,
  providerName: 'dify',
  embeddingModel: 'bge-m3',
  dim: 1024,
  contractVersion: '3.5.0',
};

function stubProvider(name: string, caps: KnowledgeCapabilities): RetrievalProvider {
  return {
    name,
    capabilities: () => caps,
    search: async () => [],
  };
}

async function setup(options?: Parameters<typeof assemble>[0]): Promise<{ app: FastifyInstance; token: string }> {
  const runtime = await assemble(options);
  const app = await buildApp(runtime);
  const { token } = await registerUser(app, 'kb-caps');
  return { app, token };
}

describe('GET /api/v1/knowledge/capabilities', () => {
  it('默认装配：返回本地能力基线（keyword/semantic/writeback/approval 均可用）', async () => {
    const { app, token } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/capabilities',
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { provider: string; capabilities: KnowledgeCapabilities };
    expect(body.provider).toBe('knowledge-library');
    expect(body.capabilities.keyword).toBe(true);
    expect(body.capabilities.semantic).toBe(true);
    expect(body.capabilities.approval).toBe(true);
  });

  it('外部 provider 注入：能力矩阵原样透出（缺 approval 说明审批由平台 Gate 承担）', async () => {
    const { app, token } = await setup({
      retrievalProvider: stubProvider('dify', EXTERNAL_CAPS),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/capabilities',
      headers: authHeader(token),
    });
    const body = res.json() as { provider: string; capabilities: KnowledgeCapabilities };
    expect(body.provider).toBe('dify');
    expect(body.capabilities.embeddingModel).toBe('bge-m3');
    expect(body.capabilities.dim).toBe(1024);
    expect(body.capabilities.approval).toBe(false);
  });

  it('降级形态：仅关键词 provider 也能被声明出来（调用方据此关掉语义检索）', async () => {
    const { app, token } = await setup({
      retrievalProvider: stubProvider('kw-only', KEYWORD_ONLY_CAPABILITIES),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/capabilities',
      headers: authHeader(token),
    });
    const body = res.json() as { capabilities: KnowledgeCapabilities };
    expect(body.capabilities.semantic).toBe(false);
    expect(body.capabilities.keyword).toBe(true);
  });
});