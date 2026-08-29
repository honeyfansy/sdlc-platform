/**
 * AT-5 单测：写命令必须带 requestId
 *  - 运行时断言（assertRequestId）：缺失 / 格式非法 → 拒绝（FR-01 负面检查）
 *  - schema 静态：command-envelope.schema.json 必须将 requestId 列入 required（契约#12）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assertRequestId, isValidRequestId, REQUEST_ID_PATTERN } from '../src/runtime/assert-request-id.ts';

const CONTRACTS_DIR = path.resolve(import.meta.dirname, '..');

// 32 位十六进制（内容哈希 sha256[:32]，FR-01）
const VALID_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const UUID_LIKE = '550e8400-e29b-41d4-a716-446655440000'; // UUID 带连字符，非法

test('AT-5 运行时断言：合法 32 位十六进制 requestId 通过', () => {
  assert.equal(isValidRequestId(VALID_ID), true);
  assert.equal(assertRequestId({ requestId: VALID_ID, action: 'approve' }, 'approve'), VALID_ID);
});

test('AT-5 运行时断言：缺失 requestId 被拒绝', () => {
  assert.throws(
    () => assertRequestId({ action: 'approve' } as never, 'approve'),
    /缺少 requestId/,
  );
});

test('AT-5 运行时断言：UUID（带连字符）被拒绝（requestId 必须是内容哈希）', () => {
  assert.equal(isValidRequestId(UUID_LIKE), false);
  assert.throws(() => assertRequestId({ requestId: UUID_LIKE }, 'approve'), /32 位十六进制/);
});

test('AT-5 运行时断言：长度不足 / 非十六进制被拒绝', () => {
  assert.equal(isValidRequestId('abc'), false);
  assert.equal(isValidRequestId('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'), false); // 32 位但非 hex
  assert.throws(() => assertRequestId({ requestId: 123 }, 'approve'), /必须是字符串/);
});

test('AT-5 schema：command-envelope.schema.json 的 required 必须包含 requestId', () => {
  const raw = readFileSync(path.join(CONTRACTS_DIR, 'src/schemas/command-envelope.schema.json'), 'utf8');
  const schema = JSON.parse(raw) as { required?: string[]; properties?: Record<string, unknown> };
  assert.ok(schema.required?.includes('requestId'), '写命令 schema 必须 required requestId');
  assert.ok(schema.properties?.requestId, 'schema 必须声明 requestId 属性');
  assert.ok(REQUEST_ID_PATTERN.test('a1b2c3d4e5f60718293a4b5c6d7e8f90'), 'pattern 自身可匹配 32 位 hex');
});
