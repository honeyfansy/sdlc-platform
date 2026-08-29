/**
 * Architecture Test 骨架自检单测：
 *  1) 自检模式：6 条规则对违规样例全捕获、对合规样例零误报（violationCaught / falsePositiveCheck）
 *  2) AT-1 边界：相对导入逃逸到其他包被捕获；包内相对导入不误报；叶子包导入 contracts-internal 被捕获
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runArchitectureCheck, checkAt1, checkAt5, collectFiles } from '../scripts/architecture-check.ts';

const RULE_IDS = ['AT-1', 'AT-2', 'AT-3', 'AT-4', 'AT-5', 'AT-6'];

test('自检：违规样例全捕获 + 合规样例零误报（6 条规则）', () => {
  const report = runArchitectureCheck({ mode: 'self-test' });
  assert.equal(report.mode, 'self-test');
  assert.equal(report.overallPassed, true, `自检必须全绿：${JSON.stringify(report.issues)}`);
  assert.equal(report.issues.length, 0, JSON.stringify(report.issues));
  for (const id of RULE_IDS) {
    assert.equal(report.violationCaught[id], true, `${id} 违规样例未被捕获`);
    assert.equal(report.falsePositiveCheck[id], true, `${id} 合规样例误报`);
  }
});

test('AT-1：跨包相对导入被捕获、包内相对导入零误报、叶子包导入 contracts-internal 被捕获', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'at1-'));
  try {
    // 包内相对导入（合规）
    const inPkg = path.join(root, 'packages/orc-gate/src/util.ts');
    mkdirSync(path.dirname(inPkg), { recursive: true });
    writeFileSync(inPkg, "import { helper } from './internal/helper';\nexport const x = helper;\n");

    // 相对导入逃逸到其他包（违规：orc-gate → orc-artifact）
    const cross = path.join(root, 'packages/orc-gate/src/leak.ts');
    mkdirSync(path.dirname(cross), { recursive: true });
    writeFileSync(cross, "import { store } from '../../orc-artifact/store';\nexport const y = store;\n");

    // 叶子包（contracts）导入 contracts-internal（违规：StageState 仅编排层内部/组合根可用）
    const internal = path.join(root, 'packages/contracts/src/cmd.ts');
    mkdirSync(path.dirname(internal), { recursive: true });
    writeFileSync(internal, "import type { StageState } from '@dlc/contracts-internal';\nexport const s: StageState | null = null;\n");

    // 编排层包导入 contracts-internal（合规）
    const orcFlow = path.join(root, 'packages/orc-flow/src/sm.ts');
    mkdirSync(path.dirname(orcFlow), { recursive: true });
    writeFileSync(orcFlow, "import type { StageState } from '@dlc/contracts-internal';\nexport const s: StageState | null = null;\n");

    const files = collectFiles(root, ['.ts']);
    const violations = checkAt1(root, files);
    const flagged = new Set(violations.map((v) => v.file));

    assert.ok(flagged.has('packages/orc-gate/src/leak.ts'), '跨包相对导入必须被捕获');
    assert.ok(flagged.has('packages/contracts/src/cmd.ts'), '叶子包导入 contracts-internal 必须被捕获');
    assert.ok(!flagged.has('packages/orc-gate/src/util.ts'), '包内相对导入不得误报');
    assert.ok(!flagged.has('packages/orc-flow/src/sm.ts'), 'orc-flow 导入 contracts-internal 属合规');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AT-5：违规 schema（requestId 未列入 required）被静态捕获，合规 schema 零误报', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'at5-'));
  try {
    const badDir = path.join(root, 'packages/contracts/src/schemas');
    const goodDir = path.join(root, 'packages/contracts/src/schemas');
    mkdirSync(badDir, { recursive: true });
    mkdirSync(goodDir, { recursive: true });
    writeFileSync(
      path.join(badDir, 'bad.schema.json'),
      JSON.stringify({
        title: 'CommandEnvelope',
        type: 'object',
        required: ['traceId'],
        properties: { requestId: { type: 'string' }, traceId: { type: 'string' } },
      }),
    );
    writeFileSync(
      path.join(goodDir, 'good.schema.json'),
      JSON.stringify({
        title: 'CommandEnvelope',
        type: 'object',
        required: ['requestId', 'traceId'],
        properties: { requestId: { type: 'string' }, traceId: { type: 'string' } },
      }),
    );
    const files = collectFiles(root, ['.schema.json']);
    const violations = checkAt5(root, files);
    const flagged = violations.map((v) => v.file);
    assert.ok(flagged.some((f) => f.endsWith('bad.schema.json')), '缺 requestId required 的 schema 必须被捕获');
    assert.ok(!flagged.some((f) => f.endsWith('good.schema.json')), '合规 schema 不得误报');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
