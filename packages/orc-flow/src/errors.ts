/**
 * M-ORC-01 流程引擎错误类型（内部）。
 *
 * 所有失败都抛出结构化错误，便于上层（组合根 @dlc/api / @dlc/worker）区分：
 *  - WorkflowNotFoundError / StageNotFoundError —— 未知 workflow / 阶段（404 类）
 *  - StateGuardError —— 状态守卫拒绝（非法转移；AT-3 状态机唯一写者语义）
 *  - TemplateCycleError —— DAG 环（F-1005 #1，启动期即失败）
 *  - TemplateValidationError —— 模板不合法（依赖引用缺失等，F-1005）
 */

/** 引擎错误基类：所有 orc-flow 抛出的错误都继承它。 */
export class EngineError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** workflow 不存在（start 未成功或 projectId 未实例化）。 */
export class WorkflowNotFoundError extends EngineError {}

/** 指定 stageId 不在模板/运行状态中。 */
export class StageNotFoundError extends EngineError {}

/** 状态机/引擎守卫拒绝非法转移或非法命令（如对 done 阶段 approve、对非暂停阶段 resume）。 */
export class StateGuardError extends EngineError {}

/** dependsOn 图存在环，拓扑排序失败（F-1005 #1）。 */
export class TemplateCycleError extends EngineError {}

/** 模板不合法（F-1005：依赖引用缺失 / 校验失败），不允许实例化。 */
export class TemplateValidationError extends EngineError {}
