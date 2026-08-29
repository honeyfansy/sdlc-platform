/**
 * 前端最小契约类型。
 *
 * 字段对齐 packages/contracts/src/generated/types.ts（S0-2 三端生成链），
 * 但只抄前端页面要用的字段，且不 import 后端包 —— 避免前端与后端 monorepo 包耦合。
 * 后端契约变更时，请以 generated/types.ts 为准人工同步本文件。
 */

/** 契约#2 项目执行状态快照（运行时单真相） */
export interface PipelineJson {
  projectId: string;
  templateRef: TemplateRef;
  stages: Record<string, StageState>;
}

/** FlowTemplate 引用（pipeline.json 内） */
export interface TemplateRef {
  id: string;
  version: string;
}

/** 契约#2 阶段状态（pipeline.json 内，编排层内部） */
export interface StageState {
  status: StageStatus;
  prevStatus?: 'pending' | 'in-progress';
  mode: 'ai' | 'manual' | 'skip';
  artifacts: ArtifactRef[];
  gateReport?: GateReport;
  failure?: {
    code?: string;
    reason?: string;
    retryable?: boolean;
    occurredAt?: string;
    attempts?: number;
  };
  basedOn?: Record<string, string>;
  l3BlockStreak?: number;
  updatedAt: string;
}

export type StageStatus =
  | 'pending'
  | 'in-progress'
  | 'needs-review'
  | 'done'
  | 'blocked'
  | 'failed'
  | 'skipped';

/** 契约#2 产物引用（Claim Check） */
export interface ArtifactRef {
  artifactId: string;
  type:
    | 'req-doc'
    | 'arch-doc'
    | 'code'
    | 'test-case'
    | 'test-strategy'
    | 'doc';
  stage: string;
  version: string;
  uri: string;
  checksum: string;
  producedBy?: string;
}

/** 契约#3 门禁结果 */
export interface GateReport {
  l1?: {
    passed?: boolean;
    errors?: string[];
  };
  l2?: {
    passed?: boolean;
    violations?: string[];
  };
  l3?: {
    score?: number;
    risk?: 'low' | 'medium' | 'high';
    flagged?: boolean;
  };
  decision: 'pass' | 'block' | 'flag';
  decidedBy: 'l1' | 'l2' | 'l3' | 'human';
  evidenceRef?: string;
}
