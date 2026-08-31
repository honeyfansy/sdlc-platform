/**
 * S0-2 三端生成链 — L1 ajv 运行时校验验证（npm run validate）
 *
 * 直接 import src/validate.ts（Node 24 type-stripping），确保验证的是
 * 编排层真正使用的运行时入口，而非一份重复实现。
 * 校验对象：src/samples/ 下的合法/非法 StageResult 样本。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMAS_DIR, validator } from '../src/validate.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SAMPLES = path.join(ROOT, 'src', 'samples');

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ✔ ${name}`);
  } else {
    console.error(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

const schemaFiles = validator.schemaNames();
const valid = JSON.parse(readFileSync(path.join(SAMPLES, 'stage-result.sample.json'), 'utf8'));
const invalid = JSON.parse(readFileSync(path.join(SAMPLES, 'stage-result.invalid.sample.json'), 'utf8'));

console.log('[verify] ajv (draft-07) 运行时校验入口 = src/validate.ts');
console.log(`[verify] schema 目录 = ${SCHEMAS_DIR}`);

// 1) 24 个 schema 全部注册并编译成功（S0 基线 20 + G 批次 4：stage-document/architecture-schema/test-result-report/code-review-result）
check(`全部 schema 注册编译成功 (${schemaFiles.length} 个)`, schemaFiles.length === 25, `实际 ${schemaFiles.length} 个`);

// 2) 合法样本必须通过
const ok = validator.validate('stage-result.schema.json', valid);
check('合法 StageResult 样本通过校验', ok.valid, JSON.stringify(ok.issues.slice(0, 3)));
check('校验结果结构完整', ok.schemaName === 'stage-result.schema.json' && Array.isArray(ok.issues));

// 3) 非法样本必须被拒绝，且错误明细可读
const bad = validator.validate('stage-result.schema.json', invalid);
check('非法 StageResult 样本被拒绝', !bad.valid, `意外通过: ${JSON.stringify(invalid).slice(0, 120)}`);
if (!bad.valid) {
  const keywords = [...new Set(bad.issues.map((i) => i.keyword))];
  check('错误明细含 enum/pattern/type 等关键字', ['enum', 'pattern', 'type'].some((k) => keywords.includes(k)), keywords.join(','));
  console.log('  —— 非法样本错误明细（前 8 条）:');
  for (const issue of bad.issues.slice(0, 8)) {
    console.log(`     /${issue.instancePath}  [${issue.keyword}] ${issue.message ?? ''}`);
  }
}

// 4) 便捷入口 validateStageResult 可用
const viaHelper = validator.validateStageResult(valid);
check('validateStageResult() 便捷入口可用', viaHelper.valid);

// 5) 引用链穿透：StageContext → ArtifactRef 的 $ref 也能解析
const ctx = JSON.parse(readFileSync(path.join(SAMPLES, 'stage-context.sample.json'), 'utf8'));
const ctxOk = validator.validate('stage-context.schema.json', ctx);
check('StageContext（含 $ref → ArtifactRef）通过校验', ctxOk.valid, JSON.stringify(ctxOk.issues.slice(0, 2)));

console.log(failed === 0 ? '\n[verify] 全部通过 ✔' : `\n[verify] ${failed} 项失败 ✘`);
process.exit(failed === 0 ? 0 : 1);
