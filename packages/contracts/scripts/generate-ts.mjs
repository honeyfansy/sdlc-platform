#!/usr/bin/env node
/**
 * S0-2 三端生成链 — [TS] json-schema-to-typescript
 *
 * 输入：src/schemas/*.schema.json（20 个，draft-07，单一事实源）
 * 输出：src/generated/types.ts（git 跟踪，禁止手改）
 *
 * 策略（见 scripts/lib/bundle-schemas.mjs）：
 *  1. 全部 schema 聚合为一个根 schema（本地文件 $ref → #/definitions/<Title>）
 *  2. 根 properties 引用全部 definitions，防止 jstt 裁剪未被引用的定义
 *  3. 一次 compile → 每个 definition 成为顶层 export interface
 *  4. 删除空的聚合根类型（DlcContracts）
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';
import { loadBundled, SCHEMAS_DIR } from './lib/bundle-schemas.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'src', 'generated');
const OUT_FILE = path.join(OUT_DIR, 'types.ts');

const BANNER =
  '/*\n' +
  ' * DO NOT EDIT — 本文件由 scripts/generate-ts.mjs 自动生成（S0-2 三端生成链）\n' +
  ' * 单一事实源：src/schemas/*.schema.json（json-schema-to-typescript 15.0.4, draft-07）\n' +
  ' * 改动请修改 schema 后运行 npm run generate:ts；手改生成物会被 CI 拒绝\n' +
  ' */\n';

/** 删除聚合根类型的空 interface 块（聚合根本身没有属性） */
function stripRootInterface(code, rootName) {
  const marker = `export interface ${rootName}`;
  const start = code.indexOf(marker);
  if (start === -1) return code;
  const braceStart = code.indexOf('{', start);
  let depth = 0;
  let i = braceStart;
  for (; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  return code.slice(0, start) + code.slice(i + 1).replace(/^\n+/, '');
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const { files, bundled } = await loadBundled();

  const ts = await compile(bundled, 'DlcContracts', {
    bannerComment: BANNER,
    additionalProperties: false,
    cwd: SCHEMAS_DIR,
    format: true,
    style: { singleQuote: true, printWidth: 100 },
  });

  const final = stripRootInterface(ts, 'DlcContracts');
  await writeFile(OUT_FILE, final, 'utf8');

  const exportedCount = (final.match(/^export (interface|type) /gm) || []).length;
  console.log(`[generate-ts] OK: ${files.length} 个 schema → ${OUT_FILE}（导出 ${exportedCount} 个类型）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
