/**
 * S0-5 契约回归 — 签名快照提取 + 兼容性比较
 *
 * 每个契约 schema 提取"签名"（字段名 + 类型 + 必填 + enum 值 + 关键约束），
 * 升级对比规则（项目定案，见《契约冻结方案-S0.md》§六 S0-5）：
 *   - 允许：新增可选字段、放宽约束（enum 扩张、约束移除/放松）→ minor
 *   - 破坏：删除字段、改类型、改必填（双向）、收缩 enum、收紧约束（新增/变更
 *     pattern/format、minimum 上调、maximum 下调、minItems 上调、
 *     additionalProperties false→true 收紧等）→ major
 * 本文件只使用可擦除 TS 语法（erasableSyntaxOnly），Node 24 可直接运行。
 */

export type Severity = 'breaking' | 'compatible';

/** 属性/值级签名（规范化：enum/required 排序去重） */
export interface PropertySignature {
  /** JSON Schema type（单值） */
  type?: string;
  /** $ref 目标（相对文件名，如 meta-header.schema.json） */
  ref?: string;
  /** enum 允许值（排序去重） */
  enum?: string[];
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  /** additionalProperties: false | true | 值 schema（map 形态） */
  additionalProperties?: false | true | PropertySignature;
  /** 数组项签名 */
  items?: PropertySignature;
  /** 嵌套对象属性 */
  properties?: Record<string, PropertySignature>;
  /** 嵌套对象必填（排序去重） */
  required?: string[];
}

/** 根级签名 */
export interface SchemaSignature {
  type?: string;
  required?: string[];
  additionalProperties?: false | true | PropertySignature;
  properties?: Record<string, PropertySignature>;
}

/** 单条变更 */
export interface SignatureChange {
  /** 变更路径，如 properties.stageId.enum / <root>.required */
  path: string;
  /** 变更类别：field_removed / field_added_optional / field_added_required /
   *  required_changed / type_changed / ref_changed / enum_shrunk / enum_expanded /
   *  constraint_tightened / constraint_relaxed */
  kind: string;
  severity: Severity;
  detail: string;
}

export interface CompareResult {
  verdict: 'identical' | 'compatible' | 'breaking';
  changes: SignatureChange[];
}

/** 数组归一化：去重 + 字符串化 + 排序；空数组返回 undefined */
function normArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const s = [...new Set(v.map(String))].sort();
  return s.length > 0 ? s : undefined;
}

/** 提取单个属性/值节点的签名 */
function extractValue(spec: Record<string, unknown> | undefined): PropertySignature | undefined {
  if (!spec || typeof spec !== 'object') return undefined;
  const out: PropertySignature = {};
  if (typeof spec.$ref === 'string') out.ref = spec.$ref;
  if (typeof spec.type === 'string') out.type = spec.type;
  else if (Array.isArray(spec.type) && spec.type.length === 1 && typeof spec.type[0] === 'string') {
    out.type = spec.type[0]; // 单值类型数组（如 ["string"]）降级为单值
  }
  const en = normArray(spec.enum);
  if (en) out.enum = en;
  if (typeof spec.pattern === 'string') out.pattern = spec.pattern;
  if (typeof spec.format === 'string') out.format = spec.format;
  if (typeof spec.minimum === 'number') out.minimum = spec.minimum;
  if (typeof spec.maximum === 'number') out.maximum = spec.maximum;
  if (typeof spec.minItems === 'number') out.minItems = spec.minItems;

  const ap = spec.additionalProperties;
  if (ap === false || ap === true) out.additionalProperties = ap;
  else if (ap && typeof ap === 'object') {
    out.additionalProperties = extractValue(ap as Record<string, unknown>);
  }

  if (spec.items && typeof spec.items === 'object') {
    out.items = extractValue(spec.items as Record<string, unknown>);
  }
  if (spec.properties && typeof spec.properties === 'object') {
    const props: Record<string, PropertySignature> = {};
    for (const [k, v] of Object.entries(spec.properties as Record<string, unknown>)) {
      const vs = extractValue(v as Record<string, unknown>);
      if (vs) props[k] = vs;
    }
    if (Object.keys(props).length > 0) out.properties = props;
    const req = normArray(spec.required);
    if (req) out.required = req;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 提取根级签名 */
export function extractSignature(schema: Record<string, unknown>): SchemaSignature {
  const sig: SchemaSignature = {};
  if (typeof schema.type === 'string') sig.type = schema.type;
  const req = normArray(schema.required);
  if (req) sig.required = req;
  const ap = schema.additionalProperties;
  if (ap === false || ap === true) sig.additionalProperties = ap;
  else if (ap && typeof ap === 'object') {
    sig.additionalProperties = extractValue(ap as Record<string, unknown>);
  }
  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, PropertySignature> = {};
    for (const [k, v] of Object.entries(schema.properties as Record<string, unknown>)) {
      const vs = extractValue(v as Record<string, unknown>);
      if (vs) props[k] = vs;
    }
    if (Object.keys(props).length > 0) sig.properties = props;
  }
  return sig;
}

/** 对比一组属性 + required 集合（根级或嵌套对象级） */
function compareProps(
  oldProps: Record<string, PropertySignature> | undefined,
  newProps: Record<string, PropertySignature> | undefined,
  oldReq: string[] | undefined,
  newReq: string[] | undefined,
  path: string,
  changes: SignatureChange[],
): void {
  const oReq = oldReq ?? [];
  const nReq = newReq ?? [];
  const keys = new Set([...Object.keys(oldProps ?? {}), ...Object.keys(newProps ?? {})]);
  for (const k of [...keys].sort()) {
    const p = path === '' ? k : `${path}.${k}`;
    const ov = oldProps?.[k];
    const nv = newProps?.[k];
    if (ov && !nv) {
      changes.push({ path: p, kind: 'field_removed', severity: 'breaking', detail: '字段被删除（破坏性）' });
      continue;
    }
    if (!ov && nv) {
      const isRequired = nReq.includes(k);
      if (isRequired) {
        changes.push({ path: p, kind: 'field_added_required', severity: 'breaking', detail: '新增必填字段（收紧，破坏性）' });
      } else {
        changes.push({ path: p, kind: 'field_added_optional', severity: 'compatible', detail: '新增可选字段（兼容）' });
      }
      continue;
    }
    compareValue(ov!, nv!, p, changes);
  }
  // required 集合双向差异：项目定案——必填集合冻结，任一方向变动均为破坏
  const oSet = new Set(oReq);
  const nSet = new Set(nReq);
  const removed = oReq.filter((x) => !nSet.has(x));
  const added = nReq.filter((x) => !oSet.has(x));
  if (removed.length > 0 || added.length > 0) {
    const parts: string[] = [];
    if (removed.length > 0) parts.push(`必填→可选: ${removed.join(', ')}`);
    if (added.length > 0) parts.push(`可选→必填: ${added.join(', ')}`);
    changes.push({
      path: `${path === '' ? '<root>' : path}.required`,
      kind: 'required_changed',
      severity: 'breaking',
      detail: `${parts.join('；')}（必填集合变动，破坏性）`,
    });
  }
}

/** 对比单个属性节点 */
function compareValue(
  oldV: PropertySignature,
  newV: PropertySignature,
  path: string,
  changes: SignatureChange[],
): void {
  if (oldV.type !== newV.type) {
    changes.push({
      path: `${path}.type`,
      kind: 'type_changed',
      severity: 'breaking',
      detail: `${oldV.type ?? '∅'} → ${newV.type ?? '∅'}（类型变更，破坏性）`,
    });
  }
  if (oldV.ref !== newV.ref) {
    changes.push({
      path: `${path}.ref`,
      kind: 'ref_changed',
      severity: 'breaking',
      detail: `${oldV.ref ?? '∅'} → ${newV.ref ?? '∅'}（$ref 变更，破坏性）`,
    });
  }
  // enum：只允许扩张
  const oE = oldV.enum ?? [];
  const nE = newV.enum ?? [];
  const removed = oE.filter((x) => !nE.includes(x));
  const added = nE.filter((x) => !oE.includes(x));
  if (removed.length > 0) {
    changes.push({
      path: `${path}.enum`,
      kind: 'enum_shrunk',
      severity: 'breaking',
      detail: `枚举收缩: 移除 ${removed.join(', ')}（破坏性）`,
    });
  } else if (added.length > 0) {
    changes.push({
      path: `${path}.enum`,
      kind: 'enum_expanded',
      severity: 'compatible',
      detail: `枚举扩张: 新增 ${added.join(', ')}（兼容）`,
    });
  }
  // 字符串约束：pattern / format
  if (oldV.pattern !== newV.pattern) {
    if (oldV.pattern && !newV.pattern) {
      changes.push({ path: `${path}.pattern`, kind: 'constraint_relaxed', severity: 'compatible', detail: '移除 pattern（放宽，兼容）' });
    } else if (!oldV.pattern && newV.pattern) {
      changes.push({ path: `${path}.pattern`, kind: 'constraint_tightened', severity: 'breaking', detail: `新增 pattern ${newV.pattern}（收紧，破坏性）` });
    } else {
      changes.push({ path: `${path}.pattern`, kind: 'constraint_tightened', severity: 'breaking', detail: `pattern 变更 ${oldV.pattern} → ${newV.pattern}（破坏性）` });
    }
  }
  if (oldV.format !== newV.format) {
    if (oldV.format && !newV.format) {
      changes.push({ path: `${path}.format`, kind: 'constraint_relaxed', severity: 'compatible', detail: '移除 format（放宽，兼容）' });
    } else if (!oldV.format && newV.format) {
      changes.push({ path: `${path}.format`, kind: 'constraint_tightened', severity: 'breaking', detail: `新增 format ${newV.format}（收紧，破坏性）` });
    } else {
      changes.push({ path: `${path}.format`, kind: 'constraint_tightened', severity: 'breaking', detail: `format 变更 ${oldV.format} → ${newV.format}（破坏性）` });
    }
  }
  // 数值约束：minimum / maximum / minItems
  if (oldV.minimum !== newV.minimum) {
    const o = oldV.minimum ?? Number.NEGATIVE_INFINITY;
    const n = newV.minimum ?? Number.NEGATIVE_INFINITY;
    if (n > o) {
      changes.push({ path: `${path}.minimum`, kind: 'constraint_tightened', severity: 'breaking', detail: `minimum ${o} → ${n}（上调，破坏性）` });
    } else {
      changes.push({ path: `${path}.minimum`, kind: 'constraint_relaxed', severity: 'compatible', detail: `minimum ${o} → ${n}（下调，兼容）` });
    }
  }
  if (oldV.maximum !== newV.maximum) {
    const o = oldV.maximum ?? Number.POSITIVE_INFINITY;
    const n = newV.maximum ?? Number.POSITIVE_INFINITY;
    if (n < o) {
      changes.push({ path: `${path}.maximum`, kind: 'constraint_tightened', severity: 'breaking', detail: `maximum ${o} → ${n}（下调，破坏性）` });
    } else {
      changes.push({ path: `${path}.maximum`, kind: 'constraint_relaxed', severity: 'compatible', detail: `maximum ${o} → ${n}（上调，兼容）` });
    }
  }
  if (oldV.minItems !== newV.minItems) {
    const o = oldV.minItems ?? 0;
    const n = newV.minItems ?? 0;
    if (n > o) {
      changes.push({ path: `${path}.minItems`, kind: 'constraint_tightened', severity: 'breaking', detail: `minItems ${o} → ${n}（上调，破坏性）` });
    } else {
      changes.push({ path: `${path}.minItems`, kind: 'constraint_relaxed', severity: 'compatible', detail: `minItems ${o} → ${n}（下调，兼容）` });
    }
  }
  // additionalProperties：false→true 放宽（兼容）；true→false 收紧（破坏性）；map 值 schema 递归比较
  const oAp = oldV.additionalProperties;
  const nAp = newV.additionalProperties;
  if (oAp !== nAp) {
    if (oAp === false && nAp === true) {
      changes.push({ path: `${path}.additionalProperties`, kind: 'constraint_relaxed', severity: 'compatible', detail: 'additionalProperties false→true（放宽，兼容）' });
    } else if (oAp === true && nAp === false) {
      changes.push({ path: `${path}.additionalProperties`, kind: 'constraint_tightened', severity: 'breaking', detail: 'additionalProperties true→false（收紧，破坏性）' });
    } else if (typeof oAp === 'object' && typeof nAp === 'object') {
      compareValue(oAp, nAp, `${path}.additionalProperties`, changes);
    } else {
      changes.push({ path: `${path}.additionalProperties`, kind: 'type_changed', severity: 'breaking', detail: 'additionalProperties 形态变更（破坏性）' });
    }
  }
  // items
  if (oldV.items || newV.items) {
    compareValue(oldV.items ?? {}, newV.items ?? {}, `${path}.items`, changes);
  }
  // 嵌套对象属性 + required
  if (oldV.properties || newV.properties) {
    compareProps(oldV.properties, newV.properties, oldV.required, newV.required, path, changes);
  } else if ((oldV.required?.length ?? 0) > 0 || (newV.required?.length ?? 0) > 0) {
    compareProps(undefined, undefined, oldV.required, newV.required, path, changes);
  }
}

/** 比较新旧签名，返回 verdict + 变更清单 */
export function compareSignatures(oldSig: SchemaSignature, newSig: SchemaSignature): CompareResult {
  const changes: SignatureChange[] = [];
  if (oldSig.type !== newSig.type) {
    changes.push({
      path: '<root>.type',
      kind: 'type_changed',
      severity: 'breaking',
      detail: `${oldSig.type ?? '∅'} → ${newSig.type ?? '∅'}（根类型变更，破坏性）`,
    });
  }
  compareProps(oldSig.properties, newSig.properties, oldSig.required, newSig.required, '', changes);
  const oAp = oldSig.additionalProperties;
  const nAp = newSig.additionalProperties;
  if (oAp !== nAp) {
    if (oAp === false && nAp === true) {
      changes.push({ path: '<root>.additionalProperties', kind: 'constraint_relaxed', severity: 'compatible', detail: 'additionalProperties false→true（放宽，兼容）' });
    } else if (oAp === true && nAp === false) {
      changes.push({ path: '<root>.additionalProperties', kind: 'constraint_tightened', severity: 'breaking', detail: 'additionalProperties true→false（收紧，破坏性）' });
    }
  }
  const verdict: CompareResult['verdict'] = changes.some((c) => c.severity === 'breaking')
    ? 'breaking'
    : changes.length > 0
      ? 'compatible'
      : 'identical';
  return { verdict, changes };
}
