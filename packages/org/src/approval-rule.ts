/**
 * 多审批人定案规则（#11）——纯函数，InMemory/Postgres 双实现共用。
 *
 * 规则语义：
 *  - any       ：任一裁决即定案（首个裁决的 decision 决定终态；缺省，向后兼容）；
 *  - majority  ：过半 = approve 票数 > 审批人总数/2；票数已不可能翻盘时提前定案
 *                （尽早闭环，与全部裁决后定案结果一致），否则待全部审批人裁决后定案；
 *  - unanimous ：全票 = 所有审批人 approve 才通过；任一 reject 立即驳回。
 */
import type { ApprovalRule, ApprovalTicketVote } from './types.js';

export interface ApprovalRuleOutcome {
  /** 是否已定案 */
  settled: boolean;
  /** 定案结果（settled=true 时有值） */
  status?: 'approved' | 'rejected';
}

/** 按规则计算当前投票是否定案（纯函数，无副作用）。 */
export function settleApproval(
  rule: ApprovalRule,
  votes: readonly ApprovalTicketVote[],
  approverIds: readonly string[],
): ApprovalRuleOutcome {
  const total = approverIds.length;
  if (total === 0) return { settled: false }; // 无审批人：永不自动定案
  const approveCount = votes.filter((v) => v.decision === 'approve').length;
  const rejectCount = votes.length - approveCount;
  const undecided = total - votes.length;

  switch (rule) {
    case 'any': {
      const first = votes[0];
      if (first === undefined) return { settled: false };
      return { settled: true, status: first.decision === 'approve' ? 'approved' : 'rejected' };
    }
    case 'unanimous':
      if (rejectCount > 0) return { settled: true, status: 'rejected' };
      if (approveCount === total) return { settled: true, status: 'approved' };
      return { settled: false };
    case 'majority':
      // 过半 = approve 票数 > total/2
      if (approveCount > total / 2) return { settled: true, status: 'approved' };
      // 即便剩余全部 approve 也无法过半 → 提前驳回（与全部裁决后定案结果一致）
      if (approveCount + undecided <= total / 2) return { settled: true, status: 'rejected' };
      return { settled: false };
  }
}
