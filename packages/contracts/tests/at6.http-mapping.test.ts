/**
 * AT-6 单测：GATE_BLOCKED 走 200 业务体（契约#3 修订 5，C1~C5）
 *  - 映射契约：SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW 恒为 200
 *  - schema 正向断言：stage-result.schema.json status 枚举包含 GATE_BLOCKED
 *  - 仓库级断言：真实扫描模式下 AT-6 必须通过（业务状态与 4xx 不同现）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { STAGE_RESULT_STATUSES, mapStageResultToHttp, isStageResultStatus } from '../src/http-mapping.ts';
import { runArchitectureCheck } from '../scripts/architecture-check.ts';

const CONTRACTS_DIR = path.resolve(import.meta.dirname, '..');

test('AT-6 映射契约：四类业务状态一律映射为 HTTP 200', () => {
  for (const s of STAGE_RESULT_STATUSES) {
    assert.equal(mapStageResultToHttp(s), 200, `${s} 必须走 200 业务体`);
  }
});

test('AT-6 映射契约：未知状态抛 RangeError', () => {
  assert.throws(() => mapStageResultToHttp('UNKNOWN' as never), /未知 StageResult.status/);
});

test('AT-6 schema：stage-result.schema.json 的 status 枚举包含 GATE_BLOCKED', () => {
  const raw = readFileSync(path.join(CONTRACTS_DIR, 'src/schemas/stage-result.schema.json'), 'utf8');
  const schema = JSON.parse(raw) as { properties: { status: { enum?: string[] } } };
  const enumValues = schema.properties.status.enum ?? [];
  assert.ok(enumValues.includes('GATE_BLOCKED'), 'GATE_BLOCKED 必须是合法业务状态（非异常）');
  assert.ok(enumValues.includes('NEEDS_REVIEW'));
  assert.ok(enumValues.includes('FAILED'));
});

test('AT-6 类型守卫：isStageResultStatus 识别四值', () => {
  assert.equal(isStageResultStatus('GATE_BLOCKED'), true);
  assert.equal(isStageResultStatus('UNKNOWN'), false);
});

test('AT-6 仓库级：真实扫描模式下 AT-6 规则通过（无业务状态与 4xx 同现的映射）', () => {
  const report = runArchitectureCheck({ mode: 'scan' });
  assert.equal(report.rules['AT-6'].passed, true, JSON.stringify(report.rules['AT-6'].violations, null, 2));
});
