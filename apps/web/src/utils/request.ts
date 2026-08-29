import { request, type RequestConfig } from '@umijs/max';
import { DEFAULT_API_BASE } from '@/constants';

/**
 * 后端控制面（@dlc/api，Fastify）地址。
 * 优先读环境变量 DLC_API_BASE（构建期注入，见 .umirc.ts define），默认 localhost:3000。
 * 前端直连后端，无 BFF 中间聚合层。
 */
export const DLC_API_BASE: string =
  process.env.DLC_API_BASE || DEFAULT_API_BASE;

/**
 * 直连 @dlc/api 控制面的请求封装。
 * 页面/服务统一从这里发起请求；后端契约就绪后在各 services 模块中按需调用。
 */
export function dlcRequest<T = unknown>(
  url: string,
  options?: Record<string, unknown>,
): Promise<T> {
  return request<T>(url, {
    ...options,
    baseURL: DLC_API_BASE,
  } as RequestConfig);
}

export default dlcRequest;
