/**
 * S0-2 三端生成链 — [L1] ajv 运行时校验入口
 *
 * 加载 src/schemas/*.schema.json（draft-07）全部 20 个契约 schema，
 * 本地相对 $ref（如 "artifact-ref.schema.json"）通过各 schema 的 $id
 * （https://dlc/contracts/<name>.schema.json）自动解析。
 *
 * 用法：
 *   import { validator, validateStageResult } from './validate.ts';
 *   const r = validateStageResult(someJson);   // r.valid + r.issues
 *
 * 该文件只使用可擦除 TS 语法（erasableSyntaxOnly），可被 Node 24 直接
 * 以 type-stripping 方式运行（scripts/verify.mjs 即如此引用）。
 */
import { Ajv } from 'ajv';
import type { ErrorObject, ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { FormatsPlugin } from 'ajv-formats';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ajv / ajv-formats 为无 exports 映射的 CJS 包：NodeNext 下 default import 会被
// TS 类型化为模块命名空间（运行时可正常互操作），此处显式取 .default 保证类型与运行时一致
const addFormats: FormatsPlugin = addFormatsModule.default;

export interface ValidationIssue {
  instancePath: string;
  keyword: string;
  message?: string;
  params?: Record<string, unknown>;
}

export interface ValidationResult {
  /** 校验是否通过 */
  valid: boolean;
  /** 不通过时的错误明细（allErrors 全量） */
  issues: ValidationIssue[];
  /** 对应的 schema 文件名，如 stage-result.schema.json */
  schemaName: string;
}

/** schema 目录（与源码同目录，保证打包后路径依然正确） */
export const SCHEMAS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schemas');

export class ContractValidator {
  readonly #validators = new Map<string, ValidateFunction>();

  constructor(schemasDir: string = SCHEMAS_DIR) {
    const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: true });
    // draft-07 format 关键字（date-time 等）支持
    addFormats(ajv);

    const files = readdirSync(schemasDir)
      .filter((f) => f.endsWith('.schema.json'))
      .sort();
    if (files.length === 0) {
      throw new Error(`[validate] ${schemasDir} 下没有 *.schema.json`);
    }

    // 先全部注册（addSchema 以 $id 为 key），再逐个编译 —— 保证 $ref 互引可解析
    for (const f of files) {
      const schema = JSON.parse(readFileSync(path.join(schemasDir, f), 'utf8'));
      ajv.addSchema(schema);
    }
    for (const f of files) {
      const schema = JSON.parse(readFileSync(path.join(schemasDir, f), 'utf8'));
      const validate = ajv.getSchema(schema.$id);
      if (!validate) {
        throw new Error(`[validate] 编译失败: ${f}`);
      }
      this.#validators.set(f, validate);
    }
  }

  /** 已注册的 schema 文件名列表（按名排序） */
  schemaNames(): string[] {
    return [...this.#validators.keys()].sort();
  }

  /** 按 schema 文件名校验任意数据 */
  validate(schemaName: string, data: unknown): ValidationResult {
    const validate = this.#validators.get(schemaName);
    if (!validate) {
      throw new Error(`[validate] 未知 schema: ${schemaName}（可用: ${[...this.#validators.keys()].join(', ')}）`);
    }
    const valid = validate(data);
    const issues: ValidationIssue[] = (validate.errors ?? []).map((e: ErrorObject) => ({
      instancePath: e.instancePath,
      keyword: e.keyword,
      message: e.message,
      params: e.params as Record<string, unknown>,
    }));
    return { valid, issues, schemaName };
  }

  /** 便捷方法：StageResult（契约#1 输出，边车 → 编排层） */
  validateStageResult(data: unknown): ValidationResult {
    return this.validate('stage-result.schema.json', data);
  }
}

/** 模块级单例：编排层可直接 import { validator } 使用 */
export const validator = new ContractValidator();

/** 便捷函数式入口 */
export function validate(schemaName: string, data: unknown): ValidationResult {
  return validator.validate(schemaName, data);
}

export function validateStageResult(data: unknown): ValidationResult {
  return validator.validateStageResult(data);
}
