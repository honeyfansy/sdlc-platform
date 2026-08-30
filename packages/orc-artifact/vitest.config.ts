/**
 * orc-artifact vitest 配置。
 *
 * fileParallelism: false —— 两个真实 Postgres 集成测试文件（postgres-artifact-metadata /
 * store-postgres）共享同一张 artifact_meta 表：若并行 worker 各自 DELETE/写入，会互相污染
 * 断言（跨文件竞态）。串行执行文件后每文件内部 beforeEach 清表即隔离。
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
