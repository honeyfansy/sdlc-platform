/**
 * @dlc/knowledge-base — 能力感知路由 + 本地兜底（ADR-013 D4）
 *
 * 与既有 `RoutingKnowledgeLibrary`（按 space 死绑实现）的区别：
 * - 本路由面向**读平面**（`RetrievalProvider`），按「space + 能力」选择实现；
 * - 匹配顺序：space 精确命中 → 能力满足 → 本地兜底；
 * - 兜底永远是本地的 `createLibraryRetrievalProvider`，保证「外部未就绪不阻塞试点」
 *   （KB 需求书 §⑥ 已承诺）。
 *
 * 不做跨 provider 的分数归一化（ADR-013 §四）：不同源的 score 只用于同源排序。
 */
import type { KnowledgeCapabilities, KnowledgeChunk } from '@dlc/contracts';
import type { KnowledgeLibrary } from './index.js';
import {
  type RetrievalProvider,
  type RetrievalQuery,
  createLibraryRetrievalProvider,
  satisfies,
} from './provider.js';

export interface ProviderRoute {
  /** 该 route 服务的 space（trim 后精确匹配）；留空 = 通配（按能力参与竞争） */
  space?: string;
  provider: RetrievalProvider;
  /** 该 route 的门槛能力（不满足则该 route 本次不参与） */
  requires?: Partial<Pick<KnowledgeCapabilities, 'keyword' | 'semantic' | 'rerank' | 'writeback'>>;
}

export interface CapabilityRouterOptions {
  routes: ProviderRoute[];
  /** 本地兜底库（必填：外部全挂时仍能检索） */
  local: KnowledgeLibrary;
  /** 兜底 provider 的能力声明（默认本地基线） */
  localCapabilities?: KnowledgeCapabilities;
}

export interface RouteDecision {
  providerName: string;
  reason: 'space' | 'capability' | 'fallback';
}

/**
 * 能力感知路由（自身即 `RetrievalProvider`，可在调用点无感替换）。
 *
 * `lastDecision()` 给出最近一次选择依据，供日志/诊断定位「为什么走了兜底」。
 */
export class CapabilityAwareRouter implements RetrievalProvider {
  readonly name = 'capability-router';
  private readonly fallback: RetrievalProvider;
  private decision: RouteDecision = { providerName: 'local', reason: 'fallback' };

  constructor(private readonly options: CapabilityRouterOptions) {
    this.fallback = createLibraryRetrievalProvider(options.local, {
      name: 'local-fallback',
      capabilities: options.localCapabilities,
    });
  }

  async capabilities(): Promise<KnowledgeCapabilities> {
    // 路由层声明自己的超集能力：本地兜底保证 keyword/approval 恒在
    return this.fallback.capabilities() as KnowledgeCapabilities;
  }

  async search(request: RetrievalQuery): Promise<KnowledgeChunk[]> {
    const provider = await this.pick(request);
    let results: KnowledgeChunk[];
    try {
      results = await provider.search(request);
    } catch {
      // 外部 provider 挂掉（超时/5xx/响应不合约）→ 退本地，不让检索故障打断阶段
      if (provider === this.fallback) throw new Error('本地兜底知识库检索失败');
      this.decision = { providerName: 'local-fallback', reason: 'fallback' };
      return this.fallback.search(request);
    }
    if (results.length > 0 || provider === this.fallback) return results;
    // 外部返回空结果时也退到本地：空命中多数是索引未灌/命名空间配错
    this.decision = { providerName: 'local-fallback', reason: 'fallback' };
    return this.fallback.search(request);
  }

  /** 最近一次选择依据 */
  lastDecision(): RouteDecision {
    return this.decision;
  }

  private async pick(request: RetrievalQuery): Promise<RetrievalProvider> {
    const need = request.mode === 'semantic' ? { semantic: true as const } : {};
    const space = request.namespace;

    for (const route of this.options.routes) {
      if (!route.space || space === undefined || route.space.trim() !== space.trim()) continue;
      const caps = await route.provider.capabilities();
      if (route.requires && !satisfies(caps, route.requires)) continue;
      if (!satisfies(caps, need)) continue;
      this.decision = { providerName: route.provider.name, reason: 'space' };
      return route.provider;
    }

    for (const route of this.options.routes) {
      if (route.space) continue; // 通配路由才参与能力竞争
      const caps = await route.provider.capabilities();
      if (route.requires && !satisfies(caps, route.requires)) continue;
      if (!satisfies(caps, need)) continue;
      this.decision = { providerName: route.provider.name, reason: 'capability' };
      return route.provider;
    }

    this.decision = { providerName: 'local-fallback', reason: 'fallback' };
    return this.fallback;
  }
}