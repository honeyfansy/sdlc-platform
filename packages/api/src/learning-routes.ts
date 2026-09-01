/**
 * @dlc/api — 学习闭环路由（缺口⑱⑲：按需求评估 + 优先级 + 高优先级即时提示 + 人 review 闭环）。
 *
 * 数据源 = @dlc/quality-archive 的按需求学习评估（RequirementLearningArchive，MVP
 * InMemoryQualityArchive；Postgres 持久化在集成阶段按该包 TODO 接入）+ @dlc/knowledge-base
 * 的 KnowledgeLibrary（经验入库：approve 时把评估建议 writeBack 入知识库，action 固定 add）。
 *
 * 语义（学习闭环，非双周固定汇总）：
 *  - 每条需求跑完出评估（byStage / avgBhs / failureRate / priority / suggestions）；
 *  - 高优先级问题（有 failed 或 avgBhs<60）即时呈现给使用者（high-priority），
 *    由使用者判断「要不要优化」；
 *  - 使用者确认后 POST optimizations 提交人 review 决策：approve → 经验入库；
 *    reject → 记录已驳回；改规则（L1/L2/L3 规则清单）接线留集成阶段（见 quality-archive
 *    submitOptimization 的 TODO(规则引擎接线) 注释）。
 *
 * 路由清单：
 *   GET  /api/v1/learning/evaluations?requirementId= → evaluateRequirement（单条需求评估；
 *                                                      无参 → listEvaluations 全部评估）
 *   GET  /api/v1/learning/high-priority               → listHighPriority（priority=high，
 *                                                      高优先级问题即时提示）
 *   POST /api/v1/learning/optimizations               → submitOptimization(body: {
 *                                                      requirementId, decision: 'approve'|'reject' })
 *
 * 错误映射：requirementId / decision 校验失败 → 400（requireString 同款，经 app.ts 统一映射）；
 * 无记录需求评估返回空评估（priority=low），不 404 —— 评估是聚合视图，非资源查询。
 *
 * 接线说明（主 agent 在 app.ts 统一接线，本文件不 import app.ts 以外的应用层）：
 *   buildApp 内新增 registerLearningRoutes(app, { qualityArchive: deps.qualityArchive,
 *   knowledgeLibrary: deps.knowledgeLibrary })，并在 AppDeps 增加 qualityArchive
 *   （compose.assemble() 已返回 ComposedRuntime.qualityArchive = InMemoryQualityArchive）。
 */
import type { FastifyInstance } from 'fastify';
import type {
  LearningKnowledgeWriter,
  RequirementLearningArchive,
} from '@dlc/quality-archive';
import type { KnowledgeLibrary } from '@dlc/knowledge-base';

export interface LearningRoutesDeps {
  /** 按需求评估的学习闭环接缝（InMemoryQualityArchive 实现；Postgres 版集成阶段接入）。 */
  qualityArchive: RequirementLearningArchive;
  /** 知识库（approve 时经验入库：KnowledgeLibrary.writeBack 的适配层注入 quality-archive）。 */
  knowledgeLibrary: KnowledgeLibrary;
}

/** 请求体最小字段断言，避免 undefined 穿透（与 org-routes.requireString 同款）。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} 必填`), { statusCode: 400 });
  }
  return value.trim();
}

/** 注册学习闭环路由（在 buildApp 内调用，见 app.ts 接线说明）。 */
export function registerLearningRoutes(app: FastifyInstance, deps: LearningRoutesDeps): void {
  const { qualityArchive, knowledgeLibrary } = deps;

  // 经验入库写入口：KnowledgeLibrary.writeBack 包一层（action 固定 add = AI 写回「新增」语义），
  // 满足 quality-archive 的结构性 LearningKnowledgeWriter（不 import knowledge-base 实现）。
  const knowledgeWriter: LearningKnowledgeWriter = {
    writeBack: (w) => knowledgeLibrary.writeBack({ ...w, action: 'add' }),
  };

  // =========================================================================
  // 缺口⑱：按需求评估（?requirementId= 单条；无参 → 全部评估，供看板/审计）
  // =========================================================================

  app.get<{ Querystring: { requirementId?: string } }>(
    '/api/v1/learning/evaluations',
    async (request) => {
      const requirementId = request.query.requirementId;
      if (requirementId !== undefined && requirementId.trim() !== '') {
        return qualityArchive.evaluateRequirement(requirementId.trim());
      }
      return qualityArchive.listEvaluations();
    },
  );

  // =========================================================================
  // 缺口⑱：高优先级问题即时提示（供使用者判断要不要优化）
  // =========================================================================

  app.get('/api/v1/learning/high-priority', async () => qualityArchive.listHighPriority());

  // =========================================================================
  // 缺口⑲：人 review 决策（approve=经验入库 / reject=记录已驳回；改规则接线留 TODO）
  // =========================================================================

  app.post('/api/v1/learning/optimizations', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      requirementId?: unknown;
      decision?: unknown;
    };
    const requirementId = requireString(body.requirementId, 'requirementId');
    const decision =
      body.decision === 'approve' ? 'approve' : body.decision === 'reject' ? 'reject' : undefined;
    if (decision === undefined) {
      throw Object.assign(new Error('decision 必填（approve / reject）'), { statusCode: 400 });
    }
    return qualityArchive.submitOptimization(requirementId, decision, knowledgeWriter);
  });
}
