/**
 * S0-2 三端生成链 — schema 聚合公共库
 *
 * 把 src/schemas/*.schema.json（20 个，draft-07）聚合为一个单一 schema：
 *   - 本地文件引用 $ref: "x.schema.json" → $ref: "#/definitions/<Title>"
 *   - 剥离 $id/$schema（聚合根统一声明 draft-07）
 *   - 根 properties 引用全部 definitions（防止工具裁剪未被引用的定义）
 *
 * 供 generate-ts.mjs（json-schema-to-typescript）与 generate-py.sh
 * （datamodel-code-generator）共用，保证三端基于同一份聚合视图。
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMAS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'src',
  'schemas',
);

/** 递归遍历，把本地文件 $ref 改写为聚合 schema 内的 #/definitions/<Title> */
function rewriteRefs(node, fileToTitle, filePath) {
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string' && value.endsWith('.schema.json')) {
      const title = fileToTitle.get(value);
      if (!title) {
        throw new Error(`[bundle-schemas] ${filePath}: 无法解析 $ref "${value}" → title 映射缺失`);
      }
      node.$ref = `#/definitions/${title}`;
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) rewriteRefs(item, fileToTitle, filePath);
    } else {
      rewriteRefs(value, fileToTitle, filePath);
    }
  }
}

/**
 * 加载并聚合全部 schema。
 * @returns {{ files: string[], definitions: Record<string, object>, bundled: object }}
 */
export async function loadBundled() {
  const files = (await readdir(SCHEMAS_DIR))
    .filter((f) => f.endsWith('.schema.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`[bundle-schemas] ${SCHEMAS_DIR} 下没有 *.schema.json`);
  }

  const fileToSchema = new Map();
  const fileToTitle = new Map();
  for (const f of files) {
    const raw = JSON.parse(await readFile(path.join(SCHEMAS_DIR, f), 'utf8'));
    if (!raw.title || typeof raw.title !== 'string') {
      throw new Error(`[bundle-schemas] ${f} 缺少 title 字段`);
    }
    fileToSchema.set(f, structuredClone(raw));
    fileToTitle.set(f, raw.title);
  }

  const seen = new Set();
  for (const title of fileToTitle.values()) {
    if (seen.has(title)) throw new Error(`[bundle-schemas] 存在重复 title: ${title}`);
    seen.add(title);
  }

  const definitions = {};
  for (const f of files) {
    const schema = fileToSchema.get(f);
    rewriteRefs(schema, fileToTitle, f);
    delete schema.$id;
    delete schema.$schema;
    definitions[schema.title] = schema;
  }

  const bundled = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://dlc/contracts/generated/aggregate.schema.json',
    title: 'DlcContracts',
    description: '聚合根：20 个契约 schema 的 definitions 容器（仅用于代码生成，不做校验）',
    type: 'object',
    properties: Object.fromEntries(
      Object.keys(definitions).map((title) => [title, { $ref: `#/definitions/${title}` }]),
    ),
    additionalProperties: false,
    definitions,
  };

  return { files, definitions, bundled };
}

// CLI 模式：node scripts/lib/bundle-schemas.mjs --out <path>（供 generate-py.sh 使用）
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const outIdx = process.argv.indexOf('--out');
  if (outIdx === -1) {
    console.error('[bundle-schemas] 用法: node scripts/lib/bundle-schemas.mjs --out <json路径>');
    process.exit(1);
  }
  const { files, bundled } = await loadBundled();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(process.argv[outIdx + 1], JSON.stringify(bundled, null, 2), 'utf8');
  console.log(`[bundle-schemas] OK: ${files.length} 个 schema → ${process.argv[outIdx + 1]}`);
}
