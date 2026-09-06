/**
 * StageStatus → antd 展示映射（Steps / Timeline / Tag 统一配色）。
 *
 * 状态语义（契约#2 StageState.status）：
 *   pending        待执行
 *   in-progress    执行中
 *   needs-review   待人工审批（标橙，Human-in-the-Loop）
 *   done           已完成
 *   blocked        已阻断（门禁打回，标红）
 *   failed         失败（标红）
 *   skipped        已跳过
 */
import type { StageState, StageStatus } from '@/services/typings';

export interface StageStatusMeta {
  label: string;
  /** antd Tag color */
  tagColor: string;
  /** antd Steps status（无 warning 枚举，needs-review 以 wait + 橙色 Tag 区分） */
  stepStatus: 'wait' | 'process' | 'finish' | 'error';
  /** antd Timeline color */
  timelineColor: string;
}

export const STAGE_STATUS_META: Record<StageStatus, StageStatusMeta> = {
  pending: {
    label: '待执行',
    tagColor: 'default',
    stepStatus: 'wait',
    timelineColor: 'gray',
  },
  'in-progress': {
    label: '执行中',
    tagColor: 'processing',
    stepStatus: 'process',
    timelineColor: 'blue',
  },
  'needs-review': {
    label: '待审批',
    tagColor: 'orange',
    stepStatus: 'wait',
    timelineColor: 'orange',
  },
  done: {
    label: '已完成',
    tagColor: 'success',
    stepStatus: 'finish',
    timelineColor: 'green',
  },
  blocked: {
    label: '已阻断',
    tagColor: 'red',
    stepStatus: 'error',
    timelineColor: 'red',
  },
  failed: {
    label: '失败',
    tagColor: 'red',
    stepStatus: 'error',
    timelineColor: 'red',
  },
  'back-to-spec-pending': {
    label: '规格回写待办',
    tagColor: 'orange',
    stepStatus: 'wait',
    timelineColor: 'orange',
  },
  skipped: {
    label: '已跳过',
    tagColor: 'default',
    stepStatus: 'wait',
    timelineColor: 'gray',
  },
};

/** 执行模式 → 中文标签（StageState.mode） */
export const STAGE_MODE_LABEL: Record<StageState['mode'], string> = {
  ai: 'AI 执行',
  manual: '人工执行',
  skip: '跳过',
};

/**
 * 展示用阶段顺序（编排层 DAG 未在 PipelineJson 暴露顺序，用 StageContext.stageId
 * 规范顺序兜底；未识别的 stageId 排最后并按字典序稳定）。
 */
export const STAGE_DISPLAY_ORDER: readonly string[] = [
  'prepare',
  'requirement',
  'architecture',
  'test-strategy',
  'test-case',
  'develop',
  'code-review',
  'test',
  'document',
];

/** 按规范顺序 + 字典序稳定排序 stageIds。 */
export function sortStageIds(stageIds: string[]): string[] {
  return [...stageIds].sort((a, b) => {
    const ia = STAGE_DISPLAY_ORDER.indexOf(a);
    const ib = STAGE_DISPLAY_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) {
      const ra = ia === -1 ? STAGE_DISPLAY_ORDER.length : ia;
      const rb = ib === -1 ? STAGE_DISPLAY_ORDER.length : ib;
      if (ra !== rb) return ra - rb;
    }
    return a.localeCompare(b);
  });
}
