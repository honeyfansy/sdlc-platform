/**
 * @dlc/api — Fastify 路由 JSON Schema（请求体/路径参数校验）。
 *
 * 定位（AT-5/AT-6）：
 *  - 请求体 schema 校验失败 → Fastify 默认 400（唯一允许的 4xx 来源之一，AT-6 只约束业务状态）；
 *  - 写命令（decisions/retry）required 含 requestId（AT-5 静态防线），格式合法性再经运行时
 *    assertRequestId（FR-01：非法 → 422）。
 *  - 业务状态一律 200（见 http-mapping.ts），schema 层不出现任何业务状态映射。
 */

/** 路径参数：单个非空字符串参数。 */
export function paramsSchema(name: string): {
  type: 'object';
  additionalProperties: boolean;
  required: [string];
  properties: Record<string, { type: 'string'; minLength: number }>;
} {
  return {
    type: 'object',
    additionalProperties: false,
    required: [name],
    properties: { [name]: { type: 'string', minLength: 1 } },
  };
}

/** POST /api/v1/stages/:stageId/decisions 请求体（SubmitDecisionInput + HumanGateDecision）。 */
export const submitDecisionBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'projectId', 'stageId', 'decision'],
  properties: {
    requestId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    stageId: { type: 'string', minLength: 1 },
    decision: {
      type: 'object',
      additionalProperties: false,
      required: ['decision', 'reviewer', 'timestamp'],
      properties: {
        decision: { enum: ['approve', 'reject', 'request-changes'] },
        reviewer: { type: 'string', minLength: 1 },
        comment: { type: 'string' },
        timestamp: { type: 'string', minLength: 1 },
      },
    },
  },
} as const;

/** POST /api/v1/stages/:stageId/retry 请求体（RetryStageSignal）。 */
export const retryStageBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'projectId', 'stageId'],
  properties: {
    requestId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    stageId: { type: 'string', minLength: 1 },
    reason: { type: 'string' },
  },
} as const;

/** POST /api/v1/stages/:stageId/cancel 请求体（ADR-015 CancelStageCommand）。 */
export const cancelStageBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'projectId', 'stageId'],
  properties: {
    requestId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    stageId: { type: 'string', minLength: 1 },
    by: { type: 'string', enum: ['user', 'budget', 'scale_in'] },
    reason: { type: 'string' },
  },
} as const;

/** POST /api/v1/stages/:stageId/steer 请求体（ADR-015 P2 SteerStageCommand；by 由登录态注入）。 */
export const steerStageBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'projectId', 'text'],
  properties: {
    requestId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    text: { type: 'string', minLength: 1, maxLength: 2000 },
  },
} as const;

/** POST /api/v1/pipeline/abort 请求体（ADR-015 AbortPipelineCommand）。 */
export const abortPipelineBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'projectId', 'by'],
  properties: {
    requestId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    by: { type: 'string', enum: ['user', 'budget'] },
    reason: { type: 'string' },
  },
} as const;

/** POST /api/v1/stages/:stageId/transition 请求体（TransitionStageInput，门控流转）。 */
export const transitionStageBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'projectId', 'stageId'],
  properties: {
    requestId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    stageId: { type: 'string', minLength: 1 },
  },
} as const;

/** POST /api/v1/artifacts 请求体（ArtifactPutInput：ref + content）。 */
export const artifactPutBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ref', 'content'],
  properties: {
    content: { type: 'string' },
    ref: {
      type: 'object',
      additionalProperties: false,
      required: ['artifactId', 'type', 'stage', 'version', 'uri', 'checksum', 'metaHeader'],
      properties: {
        artifactId: { type: 'string', minLength: 1 },
        type: { enum: ['req-doc', 'arch-doc', 'code', 'test-case', 'test-strategy', 'doc'] },
        stage: { type: 'string', minLength: 1 },
        version: { type: 'string', minLength: 1 },
        uri: { type: 'string', minLength: 1 },
        checksum: { type: 'string', minLength: 1 },
        producedBy: { type: 'string' },
        metaHeader: {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'stage', 'generated_at', 'contractVersion', 'based_on'],
          properties: {
            type: { type: 'string' },
            stage: { type: 'string' },
            generated_at: { type: 'string' },
            contractVersion: { type: 'string' },
            based_on: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
      },
    },
  },
} as const;
