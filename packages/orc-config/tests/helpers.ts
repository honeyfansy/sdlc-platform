/**
 * orc-config 单测公共构造器（内存 mock，不起真实 DB）。
 */
import { expect } from 'vitest';
import type { DependsOn, FlowTemplate, StageConfigOverride, StageNode } from '@dlc/contracts';
import type { ConfigError } from '../src/errors.js';
import { ConfigServiceImpl, type ConfigServiceImplOptions } from '../src/config-service.js';
import { InMemoryTemplateRepository, type TemplateRepository } from '../src/template-repository.js';

/** 便捷构造依赖边（waitFor 默认 'all'） */
export function dep(nodeId: string, extra: Partial<DependsOn> = {}): DependsOn {
  return { nodeId, waitFor: 'all', ...extra };
}

/** 便捷构造阶段节点 */
export function node(
  stageId: string,
  libraryRef: StageNode['libraryRef'],
  dependsOn: DependsOn[] = [],
  extra: Partial<Pick<StageNode, 'optional' | 'mode' | 'config'>> = {},
): StageNode {
  return { stageId, libraryRef, dependsOn, ...extra };
}

/** 便捷构造节点配置覆盖 */
export function cfg(partial: StageConfigOverride): StageConfigOverride {
  return partial;
}

/** 便捷构造模板（nodes 必填覆盖；其余走默认） */
export function makeTemplate(
  overrides: Partial<Omit<FlowTemplate, 'nodes'>> & { id: string; version: string; nodes: StageNode[] },
): FlowTemplate {
  return {
    name: '测试模板',
    scope: 'team',
    status: 'draft',
    ...overrides,
  };
}

/** 平台默认拓扑（六阶段 + 测试准备/用例生成，与全局默认模板一致，不含 CI/CD），可直接 publish 为 active 的合法模板 */
export function canonicalTemplate(
  id = 'team/qa/web-dlc',
  version = 'v1.0.0',
  status: FlowTemplate['status'] = 'draft',
): FlowTemplate {
  return makeTemplate({
    id,
    version,
    name: 'QA web-dlc 流程',
    scope: 'team',
    status,
    nodes: [
      node('prepare', 'prepare'),
      node('requirement', 'requirement', [dep('prepare')]),
      node('architecture', 'architecture', [dep('requirement')]),
      node('test-strategy', 'test-strategy', [dep('requirement', { waitFor: 'any' })], { optional: true, mode: 'ai' }),
      node('test-case', 'test-case', [dep('requirement'), dep('architecture'), dep('test-strategy', { waitFor: 'any', optional: true })], { mode: 'ai' }),
      node('develop', 'develop', [dep('architecture')], { mode: 'ai' }),
      node('test', 'test', [dep('develop'), dep('test-case')], { mode: 'ai' }),
      node('document', 'document', [dep('test')], { mode: 'ai' }),
    ],
  });
}

/** 内存仓储 + 服务工厂（测试统一入口） */
export function makeService(options: Partial<ConfigServiceImplOptions> = {}) {
  const repository: TemplateRepository =
    options.repository ?? new InMemoryTemplateRepository();
  const service = new ConfigServiceImpl({ repository, ...options });
  return { repository, service };
}

/** 断言某 Promise 以指定 code 的 ConfigError 拒绝 */
export async function expectConfigError(promise: Promise<unknown>, code: ConfigError['code']): Promise<ConfigError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  const err = caught as ConfigError;
  expect(err.code).toBe(code);
  return err;
}
