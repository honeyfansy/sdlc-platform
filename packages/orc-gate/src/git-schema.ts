/**
 * @dlc/orc-gate — 缺口⑨/⑩：工程+git+分支完整性 L2 规则 + 给 AI 的 schema 文档结构化校验。
 *
 * 背景（架构/设计阶段产出「给 AI 的 schema 文档」= ArchitectureSchema，契约已冻结在
 * contracts：projectId/repo/branch 必填 + 可选 services/buildCommand/testCommand）：
 * - checkGitEngineeringCompleteness（缺口⑨，L2 规则 git-engineering-completeness）：
 *   校验「完整的修改工程 + 对应的工程 git + 对应的分支」是否声明齐备——
 *   repo 缺失或 branch 缺失 → 违规「工程 git/分支不完整」；
 *   产物里没有架构 schema 声明 → 违规「缺架构 schema 声明」（可配 report-only：
 *   缺声明最多 flag 标红不阻断，其余违规一律 block 只严不松）
 * - validateArchitectureSchema（缺口⑩，L2 规则 architecture-schema-valid）：
 *   对着 ArchitectureSchema 的结构化字段校验必填项（projectId/repo/branch 非空、
 *   repo 形如 git URL、branch 非空），返回 violations
 *
 * 纯函数、确定性：同一输入 → 同一违规列表。规则接入见 l2.ts（runL2 switch）。
 * 本模块不 import @dlc/contracts（只消费 ArchitectureSchema 的结构化字段，不引契约类型，
 * 避免把契约类型带进门禁判定逻辑；schema 以 unknown 接收，形状自行守卫）。
 */

/** 工程 git 完整性违规 code（机器可读，供调用方按 code 判定阻断/标红） */
export type GitEngineeringViolationCode =
  /** 产物里没有架构 schema 声明（可 report-only） */
  | 'missing-schema-declaration'
  /** 工程 git 仓库未声明 */
  | 'missing-repo'
  /** 分支未声明 */
  | 'missing-branch';

/** 工程 git 完整性违规（code + 人类可读 message） */
export interface GitEngineeringViolation {
  code: GitEngineeringViolationCode;
  message: string;
}

/**
 * git-engineering-completeness 规则输入：
 * repo/branch 由调用方从架构 schema 或产物解析后传入（也可直接传 schema，本函数自行推导），
 * hasArchitectureSchema 标识 artifacts 里是否声明了架构 schema。
 */
export interface GitEngineeringCompletenessInput {
  /** 架构 schema 文档（ArchitectureSchema 或任意对象）；存在 → 视为「产物里声明了架构 schema」 */
  schema?: unknown;
  /** 从架构 schema / 产物解析出的 git 仓库地址（缺省则尝试从 schema.repo 推导） */
  repo?: string;
  /** 从架构 schema / 产物解析出的分支名（缺省则尝试从 schema.branch 推导） */
  branch?: string;
  /** artifacts 里是否声明了架构 schema（缺省 = schema !== undefined） */
  hasArchitectureSchema?: boolean;
}

/** git-engineering-completeness 判定结果 */
export interface GitEngineeringCompletenessResult {
  /** 工程+git+分支是否完整声明（无任何违规） */
  complete: boolean;
  /** 产物里没有架构 schema 声明（report-only 判定依据：缺声明可标红不阻断） */
  missingSchemaDeclaration: boolean;
  violations: GitEngineeringViolation[];
}

/** ArchitectureSchema 结构化校验违规（字段路径 + 人类可读 message） */
export interface ArchitectureSchemaViolation {
  /** 字段路径：'/projectId'、'/repo'、'/branch'、'/'（整体非对象） */
  path: string;
  message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/** 从 schema 对象取字符串字段（非字符串 → undefined，交给调用方判缺） */
function stringField(schema: unknown, key: string): string | undefined {
  const v = isRecord(schema) ? schema[key] : undefined;
  return typeof v === 'string' ? v : undefined;
}

/**
 * 缺口⑨：工程+git+分支完整性校验（纯函数，确定性）。
 *
 * 判定（对照冻结的 ArchitectureSchema 必填字段 projectId/repo/branch）：
 * - artifacts 里没有架构 schema 声明（hasArchitectureSchema=false 且未传 schema）→
 *   违规「缺架构 schema 声明」（report-only 开关在 L2 规则层，见 l2.ts）
 * - 有架构 schema 声明但 repo 缺失/为空 → 违规「工程 git 未声明」
 * - 有架构 schema 声明但 branch 缺失/为空 → 违规「分支未声明」
 * - repo 与 branch 齐备 → complete=true
 *
 * repo/branch 解析顺序：显式传入的 repo/branch 优先，其次从 schema 对象推导，
 * 即调用方可传「架构 schema 或产物解析结果」任一种。
 */
export function checkGitEngineeringCompleteness(
  input: GitEngineeringCompletenessInput,
): GitEngineeringCompletenessResult {
  const violations: GitEngineeringViolation[] = [];
  const schemaDeclared = input.hasArchitectureSchema ?? (input.schema !== undefined);
  const repo = input.repo ?? stringField(input.schema, 'repo');
  const branch = input.branch ?? stringField(input.schema, 'branch');

  if (!schemaDeclared) {
    // 没有架构 schema 声明 → 无法确认工程/git/分支完整性，单条缺声明违规
    // （不再叠加 repo/branch 缺失——它们是缺声明的必然结果，一条违规即完整表达）
    violations.push({
      code: 'missing-schema-declaration',
      message: '缺少架构 schema 声明（无法确认工程/git/分支完整性）',
    });
  } else {
    if (!nonEmptyString(repo)) {
      violations.push({
        code: 'missing-repo',
        message: '工程 git 未声明（repo 缺失或为空）—— 工程 git/分支不完整',
      });
    }
    if (!nonEmptyString(branch)) {
      violations.push({
        code: 'missing-branch',
        message: '分支未声明（branch 缺失或为空）—— 工程 git/分支不完整',
      });
    }
  }

  return {
    complete: violations.length === 0,
    missingSchemaDeclaration: !schemaDeclared,
    violations,
  };
}

/**
 * git 仓库地址形状：支持 URL 形式（https/http/ssh/git://）与 scp-like 形式
 * （git@host:org/repo.git）。仅做形状校验（非空 + 形如 git URL），不做可达性验证。
 */
const GIT_URL_RE = /^(?:https?|ssh|git):\/\/\S+$|^[\w.-]+@[\w.-]+:[\w./~-]+$/;

/**
 * 缺口⑩：ArchitectureSchema 结构化校验（纯函数，确定性）。
 *
 * 校验 ArchitectureSchema 必填字段（对照 contracts 冻结 schema：
 * required: projectId/repo/branch，additionalProperties: false）：
 * - 整体必须是对象
 * - projectId 非空字符串
 * - repo 非空字符串且形如 git URL
 * - branch 非空字符串
 * 返回 violations（空数组 = 合法）。只校验结构化必填字段，services/buildCommand/testCommand
 * 为可选（contracts 冻结为 optional），此处不强制。
 */
export function validateArchitectureSchema(schema: unknown): ArchitectureSchemaViolation[] {
  const violations: ArchitectureSchemaViolation[] = [];
  if (!isRecord(schema)) {
    return [{ path: '/', message: '必须是对象（ArchitectureSchema）' }];
  }
  if (!nonEmptyString(schema.projectId)) {
    violations.push({ path: '/projectId', message: 'projectId 必填（非空字符串）' });
  }
  if (!nonEmptyString(schema.repo)) {
    violations.push({ path: '/repo', message: 'repo 必填（非空字符串，git 仓库地址）' });
  } else if (!GIT_URL_RE.test(schema.repo)) {
    violations.push({ path: '/repo', message: `repo '${schema.repo}' 不是合法的 git URL` });
  }
  if (!nonEmptyString(schema.branch)) {
    violations.push({ path: '/branch', message: 'branch 必填（非空字符串）' });
  }
  return violations;
}
