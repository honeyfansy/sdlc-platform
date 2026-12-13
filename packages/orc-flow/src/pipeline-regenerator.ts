/**
 * PipelineRegenerator —— pipeline.json（契约#2 运行时状态快照）重生成器（纯函数）。
 *
 * 从「stages 状态」组装 PipelineJson：projectId + templateRef（运行时锁定版本）+
 * stages map。stages 是运行时单真相（只经 StageStateMachine 变更），本模块只做
 * 结构化快照组装，不携带任何外部依赖。
 */
import type { PipelineJson, StageState, TemplateRef } from '@dlc/contracts';

/** 纯函数：由当前 stages 状态组装 PipelineJson（不可变：返回全新对象，不改输入）。 */
export function regeneratePipeline(
  projectId: string,
  templateRef: TemplateRef,
  stages: Readonly<Record<string, StageState>>,
  aborted?: PipelineJson['aborted'],
): PipelineJson {
  const snapshot: Record<string, StageState> = {};
  for (const [stageId, state] of Object.entries(stages)) {
    snapshot[stageId] = {
      ...state,
      artifacts: state.artifacts.map((a) => ({ ...a })),
      failure: state.failure === undefined ? undefined : { ...state.failure },
      gateReport: state.gateReport === undefined ? undefined : { ...state.gateReport },
      basedOn: state.basedOn === undefined ? undefined : { ...state.basedOn },
    };
  }
  return {
    projectId,
    templateRef: { id: templateRef.id, version: templateRef.version },
    stages: snapshot,
    ...(aborted !== undefined ? { aborted } : {}),
  };
}

/** PipelineRegenerator 组件门面（纯逻辑，无状态）。 */
export class PipelineRegenerator {
  regenerate(
    projectId: string,
    templateRef: TemplateRef,
    stages: Readonly<Record<string, StageState>>,
  ): PipelineJson {
    return regeneratePipeline(projectId, templateRef, stages);
  }
}
