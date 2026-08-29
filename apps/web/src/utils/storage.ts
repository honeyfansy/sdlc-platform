/**
 * 页面间共享的轻量本地存储（无依赖；隐私模式等场景吞掉异常）。
 */

const PROJECT_ID_KEY = 'dlc:projectId';

/** 读取上次使用的 projectId（Dashboard / Approvals 共用）。 */
export function loadSavedProjectId(): string {
  try {
    return window.localStorage.getItem(PROJECT_ID_KEY) ?? '';
  } catch {
    return '';
  }
}

/** 保存 projectId（输入时即保存，页面刷新不丢）。 */
export function saveProjectId(projectId: string): void {
  try {
    window.localStorage.setItem(PROJECT_ID_KEY, projectId);
  } catch {
    // 忽略（隐私模式 / 禁用 cookie 等）
  }
}

const REVIEWER_KEY = 'dlc:reviewer';

/** 读取上次使用的审批人（Approvals 页）。 */
export function loadSavedReviewer(): string {
  try {
    return window.localStorage.getItem(REVIEWER_KEY) ?? '';
  } catch {
    return '';
  }
}

/** 保存审批人。 */
export function saveReviewer(reviewer: string): void {
  try {
    window.localStorage.setItem(REVIEWER_KEY, reviewer);
  } catch {
    // 忽略
  }
}
