import { request, type RequestConfig } from '@umijs/max';
import { DEFAULT_API_BASE } from '@/constants';

/**
 * 后端控制面（@dlc/api，Fastify）地址。
 * 采用同源相对路径：前端请求走 /api/...，由 dev server proxy（.umirc.ts）或
 * 生产反向代理（nginx）转发到 @dlc/api，前端不携带任何主机 IP/域名 ——
 * 这样部署 IP/域名变化时前端无需重建。
 */
export const DLC_API_BASE: string = DEFAULT_API_BASE;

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
