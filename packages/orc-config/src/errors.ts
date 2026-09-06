/**
 * M-ORC-05 配置管理 — 错误类型。
 *
 * 合并（F-1002 只严不松拒绝）、校验不通过、发布非法流转统一抛 ConfigError（带 code），
 * 便于调用方（编排层 / 组合根）结构化处理；code 为机器可读错误分类。
 */

/** 错误码：合并 / 校验 / 发布失败的机器可读分类 */
export type ConfigErrorCode =
  /** 引用的模板 id@version 不存在 */
  | 'TEMPLATE_NOT_FOUND'
  /** 引用的模板版本未生效（非 active），不可作为项目基线（§5.7：superseded 不可新建项目引用） */
  | 'TEMPLATE_NOT_ACTIVE'
  /** 门禁降严被拒绝（F-1002 只严不松：L1 schema 替换 / L3 block→shadow） */
  | 'GATE_RELAXATION'
  /** 项目微调越权（F-1000b：新增阶段 / 改依赖边 / 改库引用 / 跳过必做阶段） */
  | 'PROJECT_STRUCTURE_CHANGE'
  /** F-1005 校验不通过（publish 到 active 的前置门禁） */
  | 'VALIDATION_FAILED'
  /** publish 非法状态流转（draft→in-review→active 之外） */
  | 'INVALID_TRANSITION'
  /** resolveStageConfig 找不到 stageId */
  | 'STAGE_NOT_FOUND'
  /** 节点引用了阶段库之外的 libraryRef（F-1000a：团队只组装不新建） */
  | 'INVALID_LIBRARY_REF'
  /** 门禁配置单元绑定引用的 profile（id@version 或最新）不存在 */
  | 'PROFILE_NOT_FOUND'
  /** 配置了绑定仓储但未注入 profile 仓储（配置装配缺失） */
  | 'PROFILE_REPOSITORY_UNAVAILABLE';

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode, message: string) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

export function isConfigError(err: unknown): err is ConfigError {
  return err instanceof ConfigError;
}
