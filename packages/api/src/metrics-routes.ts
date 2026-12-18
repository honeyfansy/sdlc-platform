/**
 * G-06 度量看板 v1 — 度量路由（WBS 4.6）
 *
 * 只读聚合端点（数据源 = observability 的只读事件视图 readEvents + getDiagnostics，
 * 聚合计算在 @dlc/observability/src/metrics.ts，本文件只做接线与参数透传）：
 *   GET /api/v1/metrics/summary        → getDiagnostics + 聚合摘要（BHS 序列 / 门禁计数 / 失败模式 Top-N）
 *   GET /api/v1/metrics/bhs?projectId= → BHS 序列（按 traceId 分组，时间序）
 *   GET /api/v1/metrics/gates?projectId=→ 门禁通过/拦截计数
 *   GET /api/v1/metrics/failure-modes?topN= → 失败模式 Top-N（缺省 10）
 *   GET /api/v1/metrics/epoch-outcomes  → ADR-016 P1c：阶段终态按执行体代数（首跑/接管）分两栏
 *
 * projectId 查询参数：TraceEvent 尚无 projectId 字段（P7 已知 TODO，见 cost.ts F-702 注释），
 * MVP 忽略该参数返回全量；集成阶段补字段后在此过滤（三轨度量/对照组数据后续接入）。
 *
 * 旁路原则：本组端点只读 —— 观测/聚合失败回落空数据（[] / 全 0），不抛错、不写状态。
 */
import type { FastifyInstance } from 'fastify';
import type { TraceEvent } from '@dlc/contracts';
import type { Observability } from '@dlc/contracts-internal';
import {
  aggregateBhsSeries,
  aggregateEpochOutcomes,
  aggregateFailureModes,
  aggregateGateCounts,
  buildMetricsSummary,
  tokensByPerson,
  tokensByTeam,
  type MetricsDiagnostics,
} from '@dlc/observability';
import type { OrgRepository } from '@dlc/org';

export interface MetricsRoutesDeps {
  observability: Observability;
  org: OrgRepository;
}

/** ObservabilityImpl 在接缝之外暴露的只读度量视图（readEvents 为 G-06 新增只读成员）。 */
interface MetricsObservabilityView {
  readEvents?: () => Promise<TraceEvent[]>;
  getDiagnostics?: () => {
    totalEvents: number;
    validationIssues: unknown[];
    persistenceFailures: unknown[];
    exporterResults: unknown[];
  };
}

/** 注册度量路由（在 buildApp 内调用，见 app.ts）。 */
export function registerMetricsRoutes(app: FastifyInstance, deps: MetricsRoutesDeps): void {
  const obs = deps.observability as unknown as MetricsObservabilityView;

  /** 只读事件源：readEvents 缺失/抛错 → []（旁路，不阻塞页面）。 */
  const readEvents = async (): Promise<TraceEvent[]> => {
    if (typeof obs.readEvents !== 'function') return [];
    try {
      return await obs.readEvents();
    } catch {
      return [];
    }
  };

  /** 诊断计数投影（getDiagnostics 缺失 → totalEvents -1、其余 0）。 */
  const diagnostics = (): MetricsDiagnostics => {
    const raw = typeof obs.getDiagnostics === 'function' ? obs.getDiagnostics() : undefined;
    return {
      totalEvents: raw?.totalEvents ?? -1,
      validationIssues: raw?.validationIssues?.length ?? 0,
      persistenceFailures: raw?.persistenceFailures?.length ?? 0,
      exporterResults: raw?.exporterResults?.length ?? 0,
    };
  };

  app.get('/api/v1/metrics/summary', async () => {
    const events = await readEvents();
    return buildMetricsSummary(events, diagnostics());
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/v1/metrics/bhs', async ({ query }) => {
    // G-06 v1：projectId 为扩展点（补字段后过滤）。
    void query.projectId;
    // 双周趋势：只取最近 14 天事件，避免全量聚合（BHS 趋势 x 轴 = 最近事件时间）。
    const since = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    const windowed = (await readEvents()).filter((e) => e.timestamp >= since);
    return aggregateBhsSeries(windowed);
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/v1/metrics/gates', async ({ query }) => {
    // G-06 v1：同 bhs，projectId 为扩展点。
    void query.projectId;
    return aggregateGateCounts(await readEvents());
  });

  // ADR-016 P1c：失败率按 epoch 分栏——首跑 vs 接管代（机器抖动不算阶段质量差）。
  app.get('/api/v1/metrics/epoch-outcomes', async () => {
    return aggregateEpochOutcomes(await readEvents());
  });

  app.get<{ Querystring: { topN?: string } }>('/api/v1/metrics/failure-modes', async ({ query }) => {
    const parsed = Number(query.topN);
    const topN = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 10;
    return aggregateFailureModes(await readEvents(), topN);
  });

  // token 统计到「人」（阶段负责人）粒度：events 按 projectId 过滤 → tokensByStage →
  // org.stageAssignments 映射 stageId→owner → tokensByPerson。
  app.get<{ Querystring: { projectId?: string } }>(
    '/api/v1/metrics/token-cost-by-person',
    async ({ query }) => {
      const events = (await readEvents()).filter(
        (e) => !query.projectId || e.projectId === query.projectId,
      );
      const stageOwnerMap: Record<string, string> = {};
      if (query.projectId) {
        try {
          const assignments = await deps.org.stageAssignments.listByRequirement(query.projectId);
          for (const a of assignments) {
            const ownerId = a.ownerIds?.[0];
            if (ownerId) {
              const user = await deps.org.users.get(ownerId);
              if (user?.username) stageOwnerMap[a.stageId] = user.username;
            }
          }
        } catch {
          // org 查询失败：旁路，未映射的阶段归 '(unassigned)'。
        }
      }
      return tokensByPerson(events, stageOwnerMap);
    },
  );

  // token 统计到「团队」粒度（Agent Profile 成本归因）：events 的 projectId → 需求所属团队
  // → tokensByTeam；未挂团队/无 projectId 归 '(未归团队)' 孤儿桶。
  app.get('/api/v1/metrics/token-cost-by-team', async () => {
    const events = await readEvents();
    const projectIdToTeam: Record<string, string> = {};
    try {
      const requirements = await deps.org.requirements.list({});
      for (const r of requirements) {
        if (r.projectId && r.teamId) projectIdToTeam[r.projectId] = r.teamId;
      }
    } catch {
      // org 查询失败：旁路，未映射的需求归孤儿桶。
    }
    return tokensByTeam(events, projectIdToTeam);
  });
}
