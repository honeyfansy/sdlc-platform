/**
 * Pipeline API 封装（M-APP-01 读侧 + start 写侧）。
 * 直连 @dlc/api（Fastify），无 BFF；见 packages/api/src/app.ts 路由清单。
 */
import dlcRequest from '@/utils/request';
import type {
  HealthResult,
  OkResult,
  PipelineJson,
  RunningResult,
  StageConfigsResult,
  StartWorkflowResult,
  TransitionStageInput,
} from './typings';

/** GET /api/v1/health → { ok, service } */
export function getHealth(): Promise<HealthResult> {
  return dlcRequest<HealthResult>('/api/v1/health', { method: 'GET' });
}

/** GET /api/v1/projects/:projectId/pipeline → PipelineJson（未启动 → 404） */
export function getPipeline(projectId: string): Promise<PipelineJson> {
  return dlcRequest<PipelineJson>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline`,
    { method: 'GET' },
  );
}

/** GET /api/v1/projects/:projectId/running → { running } */
export function getRunning(projectId: string): Promise<RunningResult> {
  return dlcRequest<RunningResult>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/running`,
    { method: 'GET' },
  );
}

/** GET /api/v1/projects/:projectId/stage-configs → Record<stageId, StageConfig>（含 humanGate.tier，G-04） */
export function getStageConfigs(projectId: string): Promise<StageConfigsResult> {
  return dlcRequest<StageConfigsResult>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/stage-configs`,
    { method: 'GET' },
  );
}

/**
 * POST /api/v1/projects/:projectId/start → { workflowId, alreadyRunning }
 * 二次 start 返回 alreadyRunning=true（REJECT_DUPLICATE 防双跑）。
 */
export function startProject(projectId: string): Promise<StartWorkflowResult> {
  return dlcRequest<StartWorkflowResult>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/start`,
    { method: 'POST' },
  );
}

/**
 * POST /api/v1/stages/:stageId/transition → { ok: true }
 * 门控流转（阶段 2）：manual 阶段人上传文档后手动推进（pending → done → advance 下游）。
 * 仅 pending + mode=manual 阶段可流转；requestId（32 位 hex）幂等（AT-5）；
 * 非 pending / 非 manual → 409（StateGuardError）。
 */
export function transitionStage(input: TransitionStageInput): Promise<OkResult> {
  return dlcRequest<OkResult>(
    `/api/v1/stages/${encodeURIComponent(input.stageId)}/transition`,
    { method: 'POST', data: input },
  );
}
