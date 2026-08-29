/**
 * 请求错误信息提取。
 *
 * dlcRequest 基于 axios（见 src/.umi/plugin-request/request.ts），非 2xx 会 reject 一个
 * AxiosError。@dlc/api 的 setErrorHandler 统一返回：
 *   { ok: false, error: { name, message } }
 * 本工具把这些形状摊平为可读字符串，页面只负责展示，不吞异常。
 */

interface ErrorLike {
  response?: {
    status?: number;
    data?: {
      error?: { name?: string; message?: string };
    };
  };
  message?: string;
}

/** 取 HTTP 状态码（无法识别返回 undefined）。 */
export function getHttpStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const status = (error as ErrorLike).response?.status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

/** 从任意 thrown error 提取可读信息，优先后端业务 message。 */
export function getErrorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const err = error as ErrorLike;
    const backendMessage = err.response?.data?.error?.message;
    if (backendMessage) return backendMessage;
    const status = err.response?.status;
    if (typeof status === 'number') return `请求失败（HTTP ${status}）`;
    if (err.message) return err.message;
  }
  return String(error);
}
