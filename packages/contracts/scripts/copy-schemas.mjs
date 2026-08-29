#!/usr/bin/env node
/**
 * S0-3 build 收尾：把 src/schemas/*.schema.json 复制进 dist/schemas/。
 * 原因：src/validate.ts 的 SCHEMAS_DIR 按模块相对路径定位（import.meta.url → ./schemas），
 * 打包到 dist 后必须与 dist/validate.js 同层，运行时 ajv 才能加载 20 个契约 schema。
 */
import { cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src', 'schemas');
const DEST = path.join(ROOT, 'dist', 'schemas');

mkdirSync(DEST, { recursive: true });
cpSync(SRC, DEST, { recursive: true });
console.log(`[copy-schemas] OK: ${SRC} → ${DEST}`);
