/**
 * B1 覆盖率门禁测试夹具：AC 基线 / 用例映射构造器（非测试文件，供三个测试套件复用）。
 */

import type { AcBaseline, AcItem, AcMapping } from '../src/index.js';

/** AC 条目构造器：合法默认值 + 覆盖项 */
export function makeAcItem(overrides: Partial<AcItem> = {}): AcItem {
  return {
    id: 'AC-001',
    text: '系统能正确登录',
    requirementId: 'REQ-001',
    tag: 'positive',
    testable: true,
    ...overrides,
  };
}

/** AC 基线快照构造器 */
export function makeBaseline(acs: AcItem[], version = 'ac-v1'): AcBaseline {
  return {
    version,
    frozen: true,
    checksum: 'sha256:deadbeef',
    acs,
  };
}

/** 用例→AC 映射文档构造器 */
export function makeMapping(mappings: AcMapping['mappings'] = []): AcMapping {
  return { mappings };
}
