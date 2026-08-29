/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：L1 规范检查（确定性，挂载点 A：执行单元内联）。
 *
 * 用 @dlc/contracts 的 ContractValidator（ajv + 20 契约 schema）做规范校验：
 * - 产物 metaHeader 必须过 meta-header.schema.json：based_on 必填（缺字段=L1 打回）、
 *   contractVersion 必填、generated_at 合法（date-time format）
 * - 契约语义补强：contractVersion 非空、generated_at 可解析、based_on 为对象
 * - artifact 基本字段非空：artifactId / type / stage / checksum
 * - 若 GateConfig.l1.schema 配置了额外 schema 名，则每个产物再按该 schema 校验
 *   （未知 schema 名 = L1 违规，门禁只严不松）
 *
 * 注意：L1 只出判定（passed/errors），不写 StageState、不做状态转移（AT-3）。
 */

import { validator } from '@dlc/contracts';
import type { ArtifactRef } from '@dlc/contracts';
import type { L1Result } from './types.js';

/** L1 默认检查的 meta-header schema 文件名（@dlc/contracts 内置 20 契约之一） */
export const L1_META_HEADER_SCHEMA = 'meta-header.schema.json';

const BASIC_FIELDS = ['artifactId', 'type', 'stage', 'checksum'] as const;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/** 判断 RFC3339 date-time 是否可解析（schema 的 date-time format 已强校验，此处为语义兜底） */
function isValidDateTime(v: unknown): boolean {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

/**
 * L1 规范检查：逐产物校验 metaHeader schema + 基本字段非空 + 可选额外 schema。
 * 纯函数，确定性；任一产物任一检查不过 → passed=false + 对应 errors。
 */
export function runL1(artifacts: ArtifactRef[], extraSchema?: string): L1Result {
  const errors: string[] = [];

  for (const artifact of artifacts) {
    const id = isNonEmptyString(artifact.artifactId) ? artifact.artifactId : '<unknown>';

    // ---- metaHeader 规范（meta-header.schema.json，必检）----
    if (!artifact.metaHeader || typeof artifact.metaHeader !== 'object') {
      errors.push(`artifact '${id}': metaHeader 缺失`);
    } else {
      const mh = validator.validate(L1_META_HEADER_SCHEMA, artifact.metaHeader);
      if (!mh.valid) {
        for (const issue of mh.issues) {
          const at = issue.instancePath || '/';
          errors.push(`artifact '${id}' metaHeader${at}: ${issue.message ?? issue.keyword}`);
        }
      }
      // 契约语义补强（schema 不强制非空字符串，此处显式兜底）
      if (!isNonEmptyString(artifact.metaHeader.contractVersion)) {
        errors.push(`artifact '${id}': metaHeader.contractVersion 非空`);
      }
      if (!isValidDateTime(artifact.metaHeader.generated_at)) {
        errors.push(`artifact '${id}': metaHeader.generated_at 非法 date-time`);
      }
      if (!artifact.metaHeader.based_on || typeof artifact.metaHeader.based_on !== 'object') {
        errors.push(`artifact '${id}': metaHeader.based_on 缺失（L1 强制登记输入版本快照）`);
      }
    }

    // ---- artifact 基本字段非空 ----
    for (const field of BASIC_FIELDS) {
      const v = (artifact as unknown as Record<string, unknown>)[field];
      if (!isNonEmptyString(v)) {
        errors.push(`artifact '${id}': 字段 '${field}' 非空`);
      }
    }

    // ---- 可选额外 schema（GateConfig.l1.schema）----
    if (extraSchema) {
      let r;
      try {
        r = validator.validate(extraSchema, artifact);
      } catch {
        errors.push(`artifact '${id}': L1 schema '${extraSchema}' 未注册（unknown schema）`);
        continue;
      }
      if (!r.valid) {
        for (const issue of r.issues) {
          const at = issue.instancePath || '/';
          errors.push(`artifact '${id}' schema[${extraSchema}]${at}: ${issue.message ?? issue.keyword}`);
        }
      }
    }
  }

  return { passed: errors.length === 0, errors };
}
