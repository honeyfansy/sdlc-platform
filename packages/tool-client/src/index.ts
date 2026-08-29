/**
 * @dlc/tool-client — 工具层共享包（M-TOOL-01）单一入口。
 *
 * 定位：SidecarHttpClient 真实边车 HTTP 客户端（实现 contracts-internal 的 ToolExecutor 接缝），
 * 从 @dlc/api 下沉为共享叶子包，供 api / worker 两个组合根共用 —— 不 import 任何 orc-* 实现。
 *
 * 依赖边界（AT-1）：只允许 @dlc/contracts（数据契约 + L1 校验器）与
 * @dlc/contracts-internal（ToolExecutor / ToolHealth 接口，import type）。
 */
export {
  SidecarHttpClient,
  SidecarHttpError,
  SidecarProtocolError,
  type SidecarClientOptions,
} from './sidecar-client.js';
