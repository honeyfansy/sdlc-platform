/**
 * @dlc/contracts-internal — 编排层内部接缝（服务接口）单一入口
 *
 * 仅导出 seams.ts 的类型（纯类型，无运行时实现）。
 * 消费方（orc-* 各模块）用 `import type { GateChain, ... } from '@dlc/contracts-internal'`
 * 做依赖注入的结构化类型标注，禁止 import 其他 orc-* 包实现。
 */
export type * from './seams.js';
