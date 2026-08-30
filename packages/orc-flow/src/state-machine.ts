/**
 * StageStateMachine —— StageState.status 的**唯一写者**（AT-3）。
 *
 * 7 态：pending | in-progress | needs-review | done | blocked | failed | skipped。
 * 本模块是包内唯一允许产出新 StageState.status 的地方；引擎（FlowEngineImpl）与任何
 * 外部调用方都不得直接改 status —— 一律经本类转移方法（纯函数式：入参当前 StageState，
 * 返回下一 StageState；非法转移抛 StateGuardError）。
 *
 * 人工节点语义（契约#4 / v0.3）：
 *   enterNeedsReview：进入 needs-review 前记录 prevStatus（通常是 in-progress）；
 *   approve         → 恢复 prevStatus 的完成态（done）；
 *   request-changes / reject → 打回循环：in-progress（attempts+1、保留最近 failure、
 *                             产物版本递增标记上轮输出作废），等待重执行。
 */
import type { StageNode, StageState } from '@dlc/contracts';
import { StateGuardError } from './errors.js';

export type StageStatus = StageState['status'];

/** 7 态全量（测试/文档用）。 */
export const STAGE_STATUSES: readonly StageStatus[] = [
  'pending',
  'in-progress',
  'needs-review',
  'done',
  'blocked',
  'failed',
  'skipped',
] as const;

/** 终态：不可再转移。 */
const TERMINAL: ReadonlySet<StageStatus> = new Set(['done', 'skipped']);

/**
 * 版本递增（v1 → v2；v3.2 → v3.3；无数字后缀 → 追加 .1）。
 * 「重执行，版本递增」语义：打回后产物版本号递增，表示上轮输出被作废/待覆盖。
 */
/**
 * 版本递增（v1 → v2；v3.2 → v3.3；无数字后缀 → 追加 .1）。
 * 「重执行，版本递增」语义：打回后产物版本号递增，表示上轮输出被作废/待覆盖。
 * 规则：递增最后一个数字分量（语义化版本习惯：patch 递增）。
 */
export function bumpVersion(version: string): string {
  const parts = version.split(/(\d+)/);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part !== undefined && /^\d+$/.test(part)) {
      parts[i] = String(Number(part) + 1);
      return parts.join('');
    }
  }
  return `${version}.1`;
}

/**
 * 版本比较（v1 < v2 < v10；无数字前缀按字典序）。用于「重执行版本单调不减」：
 * 引擎在打回/重跑后保证产物版本 >= 上轮快照。
 */
export function compareVersions(a: string, b: string): number {
  const na = /^v?(\d+)/.exec(a)?.[1];
  const nb = /^v?(\d+)/.exec(b)?.[1];
  if (na !== undefined && nb !== undefined) {
    const diff = Number(na) - Number(nb);
    if (diff !== 0) return diff;
  }
  // 数字前缀相同 → 整串字典序（'v3.3' > 'v3.2'）
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 断言非终态；终态上任何转移都抛 StateGuardError。 */
function assertNotTerminal(state: StageState, transition: string): void {
  if (TERMINAL.has(state.status)) {
    throw new StateGuardError(
      `非法转移 ${transition}: 终态 ${state.status} 不可再转移`,
    );
  }
}

function assertStatus(state: StageState, expected: StageStatus, transition: string): void {
  if (state.status !== expected) {
    throw new StateGuardError(
      `非法转移 ${transition}: 仅允许从 ${expected} 转移，当前 ${state.status}`,
    );
  }
}

export class StageStateMachine {
  /** 初始状态：mode:skip 直接落 skipped 终态（可选阶段机制 §5.6），否则 pending。 */
  createInitial(node: StageNode, now: string): StageState {
    if (node.mode === 'skip') {
      return { status: 'skipped', mode: 'skip', artifacts: [], updatedAt: now };
    }
    return {
      status: 'pending',
      mode: node.mode ?? 'ai',
      artifacts: [],
      updatedAt: now,
    };
  }

  /** pending → in-progress（开始执行）。 */
  start(state: StageState, now: string): StageState {
    assertStatus(state, 'pending', 'start');
    return { ...state, status: 'in-progress', updatedAt: now };
  }

  /** in-progress → done（执行成功）。 */
  complete(state: StageState, now: string): StageState {
    assertStatus(state, 'in-progress', 'complete');
    return { ...state, status: 'done', prevStatus: undefined, updatedAt: now };
  }

  /** in-progress → failed（执行失败，FAILED 不触发自动重试）。attempts 归一（缺省=1）。 */
  fail(state: StageState, failure: NonNullable<StageState['failure']>, now: string): StageState {
    assertStatus(state, 'in-progress', 'fail');
    return {
      ...state,
      status: 'failed',
      failure: { ...failure, attempts: failure.attempts ?? 1 },
      updatedAt: now,
    };
  }

  /** in-progress → back-to-spec-pending（不可重试失败，挂起提请人工，Spec 修订人拍板）。 */
  backToSpec(state: StageState, failure: NonNullable<StageState['failure']>, now: string): StageState {
    assertStatus(state, 'in-progress', 'backToSpec');
    return {
      ...state,
      status: 'back-to-spec-pending',
      failure: { ...failure, attempts: failure.attempts ?? 1 },
      updatedAt: now,
    };
  }

  /** back-to-spec-pending → in-progress（Spec 修订人拍板回流重做）。 */
  resumeBackToSpec(state: StageState, now: string): StageState {
    assertStatus(state, 'back-to-spec-pending', 'resumeBackToSpec');
    return { ...state, status: 'in-progress', updatedAt: now };
  }

  /** back-to-spec-pending → failed（Spec 修订人拍板终止）。 */
  terminateBackToSpec(state: StageState, now: string): StageState {
    assertStatus(state, 'back-to-spec-pending', 'terminateBackToSpec');
    return { ...state, status: 'failed', updatedAt: now };
  }

  /** in-progress → blocked（门禁拦截 GATE_BLOCKED；与 FAILED 严格分离 QC-05）。attempts 归一。 */
  block(state: StageState, failure: NonNullable<StageState['failure']>, now: string): StageState {
    assertStatus(state, 'in-progress', 'block');
    return {
      ...state,
      status: 'blocked',
      failure: { ...failure, attempts: failure.attempts ?? 1 },
      updatedAt: now,
    };
  }

  /** in-progress → needs-review：进入人工节点前记录 prevStatus（契约#4 状态恢复）。 */
  enterNeedsReview(state: StageState, now: string): StageState {
    assertStatus(state, 'in-progress', 'enterNeedsReview');
    return { ...state, status: 'needs-review', prevStatus: 'in-progress', updatedAt: now };
  }

  /** needs-review → done：恢复 prevStatus 的完成态（approve 放行）。 */
  approve(state: StageState, now: string): StageState {
    assertStatus(state, 'needs-review', 'approve');
    return { ...state, status: 'done', prevStatus: undefined, updatedAt: now };
  }

  /**
   * needs-review → in-progress（打回循环）：attempts+1、保留最近 failure、
   * 产物版本递增（上轮输出作废，等待重执行覆盖）。仅人工节点有效。
   */
  requestChanges(state: StageState, reason: string | undefined, now: string): StageState {
    assertStatus(state, 'needs-review', 'request-changes');
    return this.returnToWork(state, reason, now, 'REQUEST_CHANGES');
  }

  /** needs-review → in-progress（打回循环），与 request-changes 同语义，默认 code REJECTED。 */
  reject(state: StageState, reason: string | undefined, now: string): StageState {
    assertStatus(state, 'needs-review', 'reject');
    return this.returnToWork(state, reason, now, 'REJECTED');
  }

  /** failed | blocked → in-progress（显式 retry-stage 信号重执行；打回循环 attempts+1）。 */
  retry(state: StageState, reason: string | undefined, now: string): StageState {
    if (state.status !== 'failed' && state.status !== 'blocked') {
      throw new StateGuardError(
        `非法转移 retry: 仅允许从 failed/blocked 重试，当前 ${state.status}`,
      );
    }
    return this.returnToWork(state, reason, now, state.failure?.code ?? 'RETRY');
  }

  /** 任意非终态 → skipped（显式跳过，终态）。 */
  skip(state: StageState, now: string): StageState {
    assertNotTerminal(state, 'skip');
    return { ...state, status: 'skipped', prevStatus: undefined, updatedAt: now };
  }

  /** 打回共用：needs-review/failed/blocked → in-progress，attempts+1、保留最近 failure、版本递增。 */
  private returnToWork(
    state: StageState,
    reason: string | undefined,
    now: string,
    fallbackCode: string,
  ): StageState {
    assertNotTerminal(state, '打回(returnToWork)');
    const prev = state.failure;
    const attempts = (prev?.attempts ?? 0) + 1;
    const failure: NonNullable<StageState['failure']> = {
      code: prev?.code ?? fallbackCode,
      reason: reason ?? prev?.reason ?? `打回：${fallbackCode}`,
      retryable: true,
      occurredAt: prev?.occurredAt ?? now,
      attempts,
    };
    return {
      ...state,
      status: 'in-progress',
      prevStatus: undefined,
      artifacts: state.artifacts.map((a) => ({ ...a, version: bumpVersion(a.version) })),
      failure,
      updatedAt: now,
    };
  }
}
