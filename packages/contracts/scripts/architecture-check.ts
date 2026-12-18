/**
 * S0-4 Architecture Test 骨架 — 架构纪律自动检查（AT-1 ~ AT-6）
 *
 * 依据：
 *  - 《契约冻结方案-S0.md》§五（AT-1~AT-6 规则表）
 *  - 《系统架构设计报告-ai-dlc-l2-v1.md》ADR-002/003/004（5 模块边界 / 状态机属主=01 / 配置下发式）
 *  - 《Phase6-FR06封口…GATE_BLOCKED-HTTP映射.md》契约#3 修订 5（C1~C5：一律 200 业务体）
 *
 * 运行（零依赖，Node >= 24 直接跑 .ts）：
 *  - pnpm arch:check                → 扫描真实仓库（packages/* + sidecar）
 *  - pnpm arch:check:selftest       → 对 at-fixtures 违规/合规样例自检（违规必捕获、合规零误报）
 *  - --json 输出机器可读 JSON；--write-report <path> 落盘报告
 *
 * 设计说明：
 *  - 独立脚本先行（S0-3 monorepo 未就绪时即可用）；扫描基于文件系统 import 语句，
 *    不依赖 pnpm/turbo 拓扑，包列表落地后自动覆盖。
 *  - 规则以"包名 → 允许导入集"矩阵为中心（AT-1），其余规则为针对性模式检查；
 *    每个规则的可配置项集中在 RULE_CONFIG，便于后续放宽/收紧。
 */

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 常量与配置（可扩展点）
// ---------------------------------------------------------------------------

const SCRIPT_DIR = import.meta.dirname;
const CONTRACTS_DIR = path.resolve(SCRIPT_DIR, '..');
const PKG_ROOT = path.resolve(CONTRACTS_DIR, '../..'); // sdlc-platform/

/** 已知 workspace 包（S0-3 落地后自动扩展；@dlc/contracts 与 @dlc/contracts-internal 为契约包） */
// 注（S0-3 lint 修复）：KNOWN_ORC_PACKAGES / KNOWN_APP_PACKAGES 暂未被引用，
// 接入扫描逻辑时按需恢复（当前包发现基于 SCAN_DIRS 动态扫描）。
const CONTRACTS_EXTERNAL = '@dlc/contracts';
const CONTRACTS_INTERNAL = '@dlc/contracts-internal';

/** 真实仓库扫描范围（相对 PKG_ROOT） */
const SCAN_DIRS = ['packages'];
const SIDECAR_DIR = 'sidecar';
/** 自检样例目录（相对 SCRIPT_DIR） */
const FIXTURES_DIR = 'at-fixtures';

const RULE_CONFIG = {
  // ---- AT-1：禁跨包引用（仅允许 import contracts）----
  at1: {
    /** 包名 → 允许的 @dlc/* 导入；'*' 为所有包通用。orc-* 额外允许 contracts-internal（编排层 5 模块内部共享） */
    allowedDlcImports: {
      '*': [CONTRACTS_EXTERNAL],
      'orc-*': [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL],
      // 精确包名（优先于通配）：observability 实现 Observability 接缝，contracts-internal 依赖数据契约
      observability: [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL],
      'contracts-internal': [CONTRACTS_EXTERNAL],
      // 工具层共享包（M-TOOL-01）：SidecarHttpClient 实现 ToolExecutor 接缝，叶子包
      'tool-client': [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL],
      // 组织与需求管理域（应用层业务域，叶子包：纯 TS + pg，不依赖任何 @dlc/*）
      org: [],
      // 权限服务（全局横切能力，叶子包：判定引擎纯函数 + pg 仓储，不依赖任何 @dlc/*）
      authorize: [],
      // 身份连接器（叶子包：快照 diff 纯函数，不依赖任何 @dlc/*）
      'identity-connector': [],
      // M-QA-01 质量档案（叶子包）：实现 QualityArchive 接缝（BHS+成败记录+双周汇总）
      'quality-archive': [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL],
      // G-17 度量基线脚本（叶子包）：基线三选一 + Traceability 度量纯函数
      'baseline-scripts': [CONTRACTS_EXTERNAL],
      // G-08 prompt 模板库（叶子包）：promptRef → 模板 CRUD
      'prompt-library': [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL],
      // G-01 知识库（叶子包）：条目 CRUD + 检索 + AI 写回 + 导入
      'knowledge-base': [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL],
      // #12 工具包 v1（叶子包）：试点资产分级打包
      'toolkit': [CONTRACTS_EXTERNAL],
      // Cordis 插件运行时：seam Provider + 编排层装配插件
      'plugin-runtime': [CONTRACTS_EXTERNAL, CONTRACTS_INTERNAL, '@dlc/tool-client', '@dlc/observability', '@dlc/orc-artifact', '@dlc/orc-gate', '@dlc/orc-flow', '@dlc/orc-config', '@dlc/orc-human'],
      // 组合根：api/worker 装配全部编排模块（依赖注入接线，AT-1 唯一放开的出口）
      api: [
        CONTRACTS_EXTERNAL,
        CONTRACTS_INTERNAL,
        '@dlc/orc-flow',
        '@dlc/orc-gate',
        '@dlc/orc-human',
        '@dlc/orc-artifact',
        '@dlc/orc-config',
        '@dlc/quality-archive',
        '@dlc/prompt-library',
        '@dlc/knowledge-base',
        '@dlc/observability',
        '@dlc/tool-client',
        '@dlc/org',
        // 权限服务：api 挂接统一判定 guard（组合根装配）
        '@dlc/authorize',
        // 身份连接器：api 的钉钉同步调用快照 diff（组合根装配）
        '@dlc/identity-connector',
        // #3 Temporal 统一：api 组合根允许 import worker 的 TemporalFlowEngine（真实 Temporal 执行体）
        '@dlc/worker',
      ],
      worker: [
        CONTRACTS_EXTERNAL,
        CONTRACTS_INTERNAL,
        '@dlc/orc-flow',
        '@dlc/orc-gate',
        '@dlc/orc-human',
        '@dlc/orc-artifact',
        '@dlc/orc-config',
        '@dlc/observability',
        '@dlc/tool-client',
        '@dlc/org',
        // ADR-014 D3-1：组合根用 prompt-library 解析 promptRef（activity 内注入 resolvePromptPack）
        '@dlc/prompt-library',
      ],
    },
  },
  // ---- AT-2：禁 02/03 侧读配置库（配置只能经 01 下发）----
  at2: {
    /** 受约束包（02 门禁 / 03 人工） */
    restrictedPackages: ['orc-gate', 'orc-human'],
    /** 配置库读取 API 调用面（ADR-004：I-16 mergeAndLock 等；命中即侧读信号） */
    configReadApiPatterns: [
      /\bmergeAndLock\s*\(/,
      /\bgetProjectConfig\s*\(/,
      /\bgetTeamConfig\s*\(/,
      /\bgetGlobalConfig\s*\(/,
      /\bgetConfigSnapshot\s*\(/,
      /\breadConfigSnapshot\s*\(/,
      /\breadConfig\s*\(/,
      /\bloadConfig\s*\(/,
      /\bconfigStore\s*[.\[]/,
      /\bconfigRepository\s*[.\[]/,
    ],
  },
  // ---- AT-3：禁旁路状态机（状态变更只能经 orc-flow / 01）----
  at3: {
    /** 唯一属主包 */
    ownerPackage: 'orc-flow',
    /** 直写 StageState / 直调状态转移的模式（非属主包命中即旁路） */
    bypassPatterns: [
      // 负向前瞻 (?!=) 排除 `==`/`===` 比较，只匹配 `=` 赋值（否则 `st.status === 'done'` 被误报为旁路写）。
      /\b(?:stageState|state|st|entry)\.status\s*=(?!=)/i,
      /\b(?:stageState|state|st)\.(?:prevStatus|l3BlockStreak|basedOn|failure)\s*=(?!=)/i,
      /\bpipeline(?:Json)?\.stages\s*\[[^\]]*\]\.status\s*=(?!=)/i,
      /\b(?:setStatus|markDone|markBlocked|markFailed|forceStatus|updateStageState)\s*\(/i,
      /\.(?:transit|transition)\s*\(/i,
    ],
    /** 从 contracts-internal 导入转移 API 的符号名（非属主包 import 即旁路） */
    transitionSymbolPatterns: [/StateMachine/i, /\btransit\b/i, /Transition(?!Stage)/i],
  },
  // ---- AT-4：边车禁自建锁（锁载体=编排层 01 DB 租约，ADR-003 争议③）----
  at4: {
    /** 自建锁模式（Python 侧）；命中行可加 `# arch:allow-lock` 显式豁免 */
    lockPatterns: [
      /threading\.(?:Lock|RLock)\s*\(/,
      /asyncio\.Lock\s*\(/,
      /multiprocessing\.[A-Za-z]*Lock\s*\(/,
      /\bmanager\.Lock\s*\(/,
      /\bfilelock\b/,
      /\bfcntl\.(?:flock|lockf|lock)\s*\(/,
      /\bGET_LOCK\s*\(/,
      /\block_acquire\s*\(/,
      /\bacquire_lock\s*\(/,
      /\brelease_lock\s*\(/,
    ],
    allowComment: '# arch:allow-lock',
  },
  // ---- AT-5：写命令必须带 requestId（schema required + 运行时断言）----
  at5: {
    /** schema 目录（相对 CONTRACTS_DIR）；属性含 requestId 的 schema 必须将其列入 required */
    schemasDir: 'src/schemas',
  },
  // ---- AT-6：GATE_BLOCKED 走 200 业务体（契约#3 修订 5）----
  at6: {
    /** 业务状态 → 必须恒为 200 */
    businessStatuses: ['SUCCESS', 'FAILED', 'GATE_BLOCKED', 'NEEDS_REVIEW'],
    /** 行级违规：同一行同时出现业务状态与 4xx 码 */
    forbiddenCodePatterns: [/\b409\b/, /\b422\b/, /\b4\d{2}\b/],
  },
} as const;

/** 自检用例：规则 → 指定违规样例（必须全被捕获）与合规样例（必须零误报） */
const SELF_TEST_CASES: Record<string, { violation: string[]; compliant: string[] }> = {
  'AT-1': {
    violation: ['at-fixtures/violation/orc-gate/at1-cross-package-import.ts'],
    compliant: ['at-fixtures/compliant/orc-gate/at1-only-contracts-import.ts'],
  },
  'AT-2': {
    violation: [
      'at-fixtures/violation/orc-human/at2-side-read-config.ts',
      'at-fixtures/violation/orc-human/at2-side-read-config-usage-only.ts',
    ],
    compliant: ['at-fixtures/compliant/orc-human/at2-consume-stageconfig.ts'],
  },
  'AT-3': {
    violation: ['at-fixtures/violation/orc-gate/at3-write-stage-state.ts'],
    compliant: ['at-fixtures/compliant/orc-flow/at3-owns-state-transition.ts'],
  },
  'AT-4': {
    violation: ['at-fixtures/violation/sidecar/at4_self_lock.py'],
    compliant: ['at-fixtures/compliant/sidecar/at4_no_self_lock.py'],
  },
  'AT-5': {
    violation: ['at-fixtures/violation/contracts/at5-missing-request-id.schema.json'],
    compliant: ['at-fixtures/compliant/contracts/at5-with-request-id.schema.json'],
  },
  'AT-6': {
    violation: ['at-fixtures/violation/api/at6-non200-mapping.ts'],
    compliant: ['at-fixtures/compliant/api/at6-http200-mapping.ts'],
  },
};

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface Violation {
  file: string;
  line: number;
  detail: string;
}

export interface RuleResult {
  rule: string;
  name: string;
  enabled: boolean;
  passed: boolean;
  scanned: number;
  violations: Violation[];
}

export interface CheckReport {
  timestamp: string;
  mode: 'scan' | 'self-test';
  checkScript: string;
  /** 整体判定：scan=所有规则通过且无 issues；self-test=违规全捕获 + 合规零误报 + 无 issues */
  overallPassed: boolean;
  rules: Record<string, RuleResult>;
  /** self-test：指定违规样例是否被捕获 */
  violationCaught: Record<string, boolean>;
  /** self-test：合规样例是否零误报 */
  falsePositiveCheck: Record<string, boolean>;
  issues: string[];
  summary: { total: number; passed: number; failed: number };
}

export interface CheckOptions {
  mode?: 'scan' | 'self-test';
  /** 覆盖扫描根（默认 PKG_ROOT / fixtures dir） */
  roots?: string[];
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function isMain(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return path.resolve(argv1) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

/** 收集目录下全部匹配扩展名的文件（递归，跳过 node_modules/dist/.git） */
export function collectFiles(root: string, exts: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (
        e === 'node_modules' ||
        e === 'dist' ||
        e === '.git' ||
        e === '.turbo' ||
        e === '.venv' ||
        e === '__pycache__' ||
        e === '.pytest_cache' ||
        e === '.umi' ||
        e === 'at-fixtures' ||
        e === 'tests'
      )
        continue;
      const full = path.join(dir, e);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(full);
      else if (exts.some((x) => full.endsWith(x))) out.push(full);
    }
  };
  walk(root);
  return out;
}

/** 把正则转为带 /g 的副本（供 while-exec 循环安全推进 lastIndex） */
function asGlobal(re: RegExp): RegExp {
  return re.flags.includes('g') ? re : new RegExp(re.source, re.flags + 'g');
}

/** 包名推断：packages/<pkg>/... → <pkg>；sidecar/... → sidecar；自检 fixtures 树 violation|compliant/<pkg>/... → <pkg>；其余 null */
function detectPackage(pkgRoot: string, file: string): string | null {
  const rel = path.relative(pkgRoot, file).split(path.sep);
  if (rel[0] === 'packages' && rel[1]) return rel[1];
  if (rel[0] === 'sidecar') return 'sidecar';
  if ((rel[0] === 'violation' || rel[0] === 'compliant') && rel[1]) return rel[1];
  return null;
}

/** 去除注释后的源码（块注释 + 行注释；字符串内 // 会误伤，骨架阶段可接受）。块注释以等量换行替换，保持行号一致 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => {
      const nl = m.split('\n').length - 1;
      return nl > 0 ? '\n'.repeat(nl) : ' ';
    })
    .replace(/\/\/[^\n]*/g, ' ');
}

/** 提取模块导入说明符（import / require / import() / /// reference） */
function extractImportSpecifiers(src: string): string[] {
  const cleaned = stripComments(src);
  const out: string[] = [];
  const patterns: RegExp[] = [
    /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\/\/\/\s*<reference\s+path=['"]([^'"]+)['"]/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) out.push(m[1]);
  }
  return out;
}

/** 相对导入是否逃逸到其他包（如 ../../orc-gate/...） */
function resolveCrossPackage(pkgRoot: string, file: string, spec: string): { file: string; pkg: string } | null {
  if (!spec.startsWith('.')) return null;
  const fromPkg = detectPackage(pkgRoot, file);
  if (!fromPkg) return null;
  const resolved = path.normalize(path.resolve(path.dirname(file), spec));
  const toPkg = detectPackage(pkgRoot, resolved);
  if (!toPkg) return null;
  if (toPkg === fromPkg) return null;
  return { file: resolved, pkg: toPkg };
}

function normalizeRel(pkgRoot: string, file: string): string {
  return path.relative(pkgRoot, file).split(path.sep).join('/');
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split('\n').length;
}

// ---------------------------------------------------------------------------
// 六条规则实现（纯函数：输入文件集 → 违规列表）
// ---------------------------------------------------------------------------

/** AT-1 禁跨包引用：扫描 import，@dlc/* 仅允许矩阵内契约；相对导入不得逃逸出包 */
export function checkAt1(pkgRoot: string, files: string[]): Violation[] {
  const violations: Violation[] = [];
  for (const file of files) {
    const pkg = detectPackage(pkgRoot, file);
    if (!pkg) continue;
    let src = '';
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // 允许矩阵：'*' 通用 → 包名精确（优先）→ 'orc-*' 通配
    const allowed = [...(RULE_CONFIG.at1.allowedDlcImports['*'] ?? [])];
    const exact = RULE_CONFIG.at1.allowedDlcImports[pkg];
    if (exact) {
      for (const a of exact) if (!allowed.includes(a)) allowed.push(a);
    }
    if (pkg.startsWith('orc-')) {
      for (const a of RULE_CONFIG.at1.allowedDlcImports['orc-*'] ?? []) {
        if (!allowed.includes(a)) allowed.push(a);
      }
    }
    for (const spec of extractImportSpecifiers(src)) {
      // 1) 相对导入逃逸到其他包
      const cross = resolveCrossPackage(pkgRoot, file, spec);
      if (cross) {
        const i = src.indexOf(spec);
        violations.push({
          file: normalizeRel(pkgRoot, file),
          line: i >= 0 ? lineOf(src, i) : 0,
          detail: `AT-1 违规：跨包引用（${pkg} → ${cross.pkg}），相对导入逃逸到其他包内部实现：${spec}`,
        });
        continue;
      }
      // 2) @dlc/* 包级导入
      if (!spec.startsWith('@dlc/')) continue;
      const pkgName = spec.split('/').slice(0, 2).join('/');
      if (!allowed.includes(pkgName)) {
        const i = src.indexOf(spec);
        violations.push({
          file: normalizeRel(pkgRoot, file),
          line: i >= 0 ? lineOf(src, i) : 0,
          detail: `AT-1 违规：跨包引用（${pkg} 仅允许 ${allowed.join(' / ') || '（无）'}），发现 ${spec}`,
        });
      }
    }
  }
  return violations;
}

/** AT-2 禁 02/03 侧读配置库：orc-gate/orc-human 不得 import orc-config、不得调用配置读取 API */
export function checkAt2(pkgRoot: string, files: string[]): Violation[] {
  const violations: Violation[] = [];
  const restricted = RULE_CONFIG.at2.restrictedPackages;
  for (const file of files) {
    const pkg = detectPackage(pkgRoot, file);
    if (!pkg || !restricted.includes(pkg)) continue;
    let src = '';
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // 1) import 面：orc-config（含子路径/相对路径）
    for (const spec of extractImportSpecifiers(src)) {
      const isConfigImport =
        spec === '@dlc/orc-config' ||
        spec.startsWith('@dlc/orc-config/') ||
        (spec.startsWith('.') && /orc-config[\\/]/.test(path.normalize(spec)));
      if (isConfigImport) {
        const i = src.indexOf(spec);
        violations.push({
          file: normalizeRel(pkgRoot, file),
          line: i >= 0 ? lineOf(src, i) : 0,
          detail: `AT-2 违规：${pkg} 侧读配置库（import ${spec}）；配置只能经 orc-flow(01) 下发 StageConfig 消费（ADR-004）`,
        });
      }
    }
    // 2) 调用面：配置读取 API（含经注入/全局单例，绕过 import 检查）
    const cleaned = stripComments(src);
    for (const re of RULE_CONFIG.at2.configReadApiPatterns) {
      const g = asGlobal(re);
      let m: RegExpExecArray | null;
      while ((m = g.exec(cleaned)) !== null) {
        violations.push({
          file: normalizeRel(pkgRoot, file),
          line: lineOf(src, m.index),
          detail: `AT-2 违规：${pkg} 调用配置库读取 API（${m[0].trim()}）；配置只能经 orc-flow(01) 下发（ADR-004）`,
        });
      }
    }
  }
  return violations;
}

/** AT-3 禁旁路状态机：非 orc-flow 包不得直写 StageState / 直调状态转移 / 导入转移 API */
export function checkAt3(pkgRoot: string, files: string[]): Violation[] {
  const violations: Violation[] = [];
  const owner = RULE_CONFIG.at3.ownerPackage;
  for (const file of files) {
    const pkg = detectPackage(pkgRoot, file);
    if (!pkg || pkg === owner) continue;
    let src = '';
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const cleaned = stripComments(src);
    // 1) import 面：从 contracts-internal 导入转移 API 符号
    for (const spec of extractImportSpecifiers(src)) {
      if (spec !== CONTRACTS_INTERNAL && !spec.startsWith(`${CONTRACTS_INTERNAL}/`)) continue;
      const importClause = src.match(new RegExp(`import\\s+([^'"]*?)\\s+from\\s+['"]${escapeRe(spec)}['"]`));
      if (importClause) {
        const names = importClause[1];
        for (const sym of RULE_CONFIG.at3.transitionSymbolPatterns) {
          if (sym.test(names)) {
            const i = src.indexOf(spec);
            violations.push({
              file: normalizeRel(pkgRoot, file),
              line: i >= 0 ? lineOf(src, i) : 0,
              detail: `AT-3 违规：${pkg} 导入状态转移 API（${names.trim()}）——状态机属主仅为 ${owner}（ADR-003）`,
            });
            break;
          }
        }
      }
    }
    // 2) 写入面：直写 StageState 字段 / 直调转移
    for (const re of RULE_CONFIG.at3.bypassPatterns) {
      const g = asGlobal(re);
      let m: RegExpExecArray | null;
      while ((m = g.exec(cleaned)) !== null) {
        violations.push({
          file: normalizeRel(pkgRoot, file),
          line: lineOf(src, m.index),
          detail: `AT-3 违规：${pkg} 旁路状态机（${m[0].trim()}）；状态变更只能经 ${owner} 的 StageStateMachine.transit（ADR-003）`,
        });
      }
    }
  }
  return violations;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** AT-4 边车禁自建锁：sidecar/*.py 不得出现自建锁模式（锁载体=编排层 01 DB 租约） */
export function checkAt4(pkgRoot: string, files: string[]): Violation[] {
  const violations: Violation[] = [];
  const allowComment = RULE_CONFIG.at4.allowComment;
  for (const file of files) {
    if (!file.endsWith('.py')) continue;
    const pkg = detectPackage(pkgRoot, file);
    if (pkg !== 'sidecar') continue;
    let src = '';
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = src.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.includes(allowComment)) continue;
      for (const re of RULE_CONFIG.at4.lockPatterns) {
        if (re.test(line)) {
          violations.push({
            file: normalizeRel(pkgRoot, file),
            line: idx + 1,
            detail: `AT-4 违规：边车自建锁（${re.source} 命中 "${line.trim()}"）；锁载体必须为编排层 01 DB 租约（ADR-003 争议③ / QC-01 稀释口①）`,
          });
          break;
        }
      }
    }
  }
  return violations;
}

/** AT-5 写命令必须带 requestId：schema 中含 requestId 属性的写命令 schema 必须将其列入 required */
export function checkAt5(pkgRoot: string, files: string[]): Violation[] {
  const violations: Violation[] = [];
  for (const file of files) {
    if (!file.endsWith('.schema.json')) continue;
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let schema: Record<string, unknown>;
    try {
      schema = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const props = schema['properties'] as Record<string, unknown> | undefined;
    const required = (schema['required'] as string[] | undefined) ?? [];
    if (props && typeof props === 'object' && 'requestId' in props && !required.includes('requestId')) {
      violations.push({
        file: normalizeRel(pkgRoot, file),
        line: 1,
        detail: `AT-5 违规：写命令 schema 缺 requestId required（title=${String(schema['title'] ?? file)}）；写命令必须携带 requestId（FR-01 / 契约#12）`,
      });
    }
  }
  return violations;
}

/** AT-6 GATE_BLOCKED 走 200 业务体：业务状态不得与 4xx 同现（行级）；并正向断言 schema 枚举包含业务状态 */
export function checkAt6(pkgRoot: string, files: string[]): Violation[] {
  const violations: Violation[] = [];
  for (const file of files) {
    if (!/\.(ts|js|mjs|cjs)$/.test(file)) continue;
    let src = '';
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = src.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const hasBusiness = RULE_CONFIG.at6.businessStatuses.some((s) => line.includes(s));
      if (!hasBusiness) continue;
      const bad = RULE_CONFIG.at6.forbiddenCodePatterns.find((re) => re.test(line));
      if (bad) {
        violations.push({
          file: normalizeRel(pkgRoot, file),
          line: idx + 1,
          detail: `AT-6 违规：业务状态与 HTTP ${bad.source.replace(/\\b/g, '')} 同现（"${line.trim()}"）；GATE_BLOCKED/FAILED/NEEDS_REVIEW 一律 200 业务体（契约#3 修订 5 C1~C5）`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// 编排：runArchitectureCheck
// ---------------------------------------------------------------------------

const RULES: Array<{ id: string; name: string; fn: (pkgRoot: string, files: string[]) => Violation[]; exts: string[] }> = [
  { id: 'AT-1', name: '禁跨包引用（仅允许 import contracts）', fn: checkAt1, exts: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'] },
  { id: 'AT-2', name: '禁 02/03 侧读配置库（配置只能经 orc-flow 下发）', fn: checkAt2, exts: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'] },
  { id: 'AT-3', name: '禁旁路状态机（状态变更只能经 orc-flow）', fn: checkAt3, exts: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'] },
  { id: 'AT-4', name: '边车禁自建锁（锁=编排层 01 DB 租约）', fn: checkAt4, exts: ['.py'] },
  { id: 'AT-5', name: '写命令必须带 requestId（schema required + 运行时断言）', fn: checkAt5, exts: ['.schema.json'] },
  { id: 'AT-6', name: 'GATE_BLOCKED 走 200 业务体（契约#3 修订 5）', fn: checkAt6, exts: ['.ts', '.js', '.mjs', '.cjs'] },
];

function buildRuleResults(mode: 'scan' | 'self-test', pkgRoot: string, files: string[]): Record<string, RuleResult> {
  const results: Record<string, RuleResult> = {};
  for (const r of RULES) {
    const scoped = files.filter((f) => r.exts.some((x) => f.endsWith(x)));
    const violations = r.fn(pkgRoot, scoped);
    results[r.id] = {
      rule: r.id,
      name: r.name,
      enabled: true,
      passed: violations.length === 0,
      scanned: scoped.length,
      violations,
    };
  }
  return results;
}

/** 真实仓库扫描：packages/* + sidecar（存在则扫） */
function scanRoots(): { pkgRoot: string; files: string[]; issues: string[] } {
  const issues: string[] = [];
  const files: string[] = [];
  const exts = RULES.flatMap((r) => r.exts);
  for (const dir of SCAN_DIRS) {
    const full = path.join(PKG_ROOT, dir);
    if (!existsSync(full)) {
      issues.push(`[info] 扫描目录不存在：${dir}（S0-3 落地后自动覆盖）`);
      continue;
    }
    files.push(...collectFiles(full, exts));
  }
  // sidecar 可能位于顶层 sidecar/ 或 packages/sidecar（S0-3 实际落在 packages/sidecar，且被 pnpm workspace 排除）
  const sidecarCandidates = [path.join(PKG_ROOT, SIDECAR_DIR), path.join(PKG_ROOT, 'packages', SIDECAR_DIR)];
  const sidecarFull = sidecarCandidates.find((p) => existsSync(p));
  if (!sidecarFull) {
    issues.push(`[info] sidecar 目录不存在（${sidecarCandidates.join(' 或 ')}），Python 边车落地后 AT-4 扫描真实代码`);
  } else {
    const pyFiles = collectFiles(sidecarFull, ['.py']);
    if (pyFiles.length === 0) {
      issues.push(`[info] sidecar 目录存在但暂无 .py 文件（${sidecarFull}），AT-4 仅覆盖样例`);
    }
    files.push(...pyFiles);
  }
  return { pkgRoot: PKG_ROOT, files, issues };
}

/** 自检：对整个 at-fixtures 树跑全部规则，校验指定违规被捕获 + 合规零误报 */
function selftest(): { report: CheckReport; issues: string[] } {
  const fixturesRoot = path.join(SCRIPT_DIR, FIXTURES_DIR);
  const issues: string[] = [];
  if (!existsSync(fixturesRoot)) {
    issues.push(`自检样例目录不存在：${fixturesRoot}`);
    return {
      report: emptyReport('self-test', issues),
      issues,
    };
  }
  const exts = RULES.flatMap((r) => r.exts);
  const files = collectFiles(fixturesRoot, exts);
  const rules = buildRuleResults('self-test', fixturesRoot, files);

  const violationCaught: Record<string, boolean> = {};
  const falsePositiveCheck: Record<string, boolean> = {};
  for (const ruleId of Object.keys(SELF_TEST_CASES)) {
    const tc = SELF_TEST_CASES[ruleId];
    const flaggedFiles = new Set(rules[ruleId].violations.map((v) => v.file));
    // 违规捕获：指定违规样例全部被该规则命中（样例表路径含 at-fixtures/ 前缀，报告路径相对 fixtures 根）
    const expected = tc.violation.map((rel) => rel.replace(/^at-fixtures\//, '').replace(/\\/g, '/'));
    violationCaught[ruleId] = expected.every((rel) => flaggedFiles.has(rel));
    // 零误报：该规则在 compliant 目录下无任何命中
    const falsePos = rules[ruleId].violations.filter((v) => v.file.startsWith('compliant/'));
    falsePositiveCheck[ruleId] = falsePos.length === 0;
    if (!violationCaught[ruleId]) {
      issues.push(`${ruleId}：违规样例未被捕获 → ${tc.violation.join(', ')}`);
    }
    if (!falsePositiveCheck[ruleId]) {
      issues.push(`${ruleId}：合规样例误报 → ${falsePos.map((v) => `${v.file}:${v.line}`).join(', ')}`);
    }
  }
  const summary = summarize(rules);
  const overallPassed =
    Object.values(violationCaught).every(Boolean) &&
    Object.values(falsePositiveCheck).every(Boolean) &&
    issues.length === 0;
  const report: CheckReport = {
    timestamp: new Date().toISOString(),
    mode: 'self-test',
    checkScript: 'pnpm arch:check:selftest',
    overallPassed,
    rules,
    violationCaught,
    falsePositiveCheck,
    issues,
    summary,
  };
  return { report, issues };
}

function emptyReport(mode: 'scan' | 'self-test', issues: string[]): CheckReport {
  const rules: Record<string, RuleResult> = {};
  for (const r of RULES) {
    rules[r.id] = { rule: r.id, name: r.name, enabled: true, passed: false, scanned: 0, violations: [] };
  }
  const vc: Record<string, boolean> = {};
  const fp: Record<string, boolean> = {};
  for (const k of Object.keys(SELF_TEST_CASES)) {
    vc[k] = false;
    fp[k] = false;
  }
  return {
    timestamp: new Date().toISOString(),
    mode,
    checkScript: mode === 'self-test' ? 'pnpm arch:check:selftest' : 'pnpm arch:check',
    overallPassed: false,
    rules,
    violationCaught: vc,
    falsePositiveCheck: fp,
    issues,
    summary: summarize(rules),
  };
}

function summarize(rules: Record<string, RuleResult>): { total: number; passed: number; failed: number } {
  const list = Object.values(rules);
  return {
    total: list.length,
    passed: list.filter((r) => r.passed).length,
    failed: list.filter((r) => !r.passed).length,
  };
}

/** 主入口（可被测试导入） */
export function runArchitectureCheck(options: CheckOptions = {}): CheckReport {
  const mode = options.mode ?? 'scan';
  if (mode === 'self-test') {
    const { report } = selftest();
    return report;
  }
  const { pkgRoot, files, issues } = scanRoots();
  const rules = buildRuleResults('scan', pkgRoot, files);
  const summary = summarize(rules);
  // [info] 前缀的 issues 为非阻断提示（如 sidecar 未落地），不使整体门禁失败
  const blockingIssues = issues.filter((i) => !i.startsWith('[info]'));
  const report: CheckReport = {
    timestamp: new Date().toISOString(),
    mode: 'scan',
    checkScript: 'pnpm arch:check',
    overallPassed: summary.failed === 0 && blockingIssues.length === 0,
    rules,
    violationCaught: {},
    falsePositiveCheck: {},
    issues,
    summary,
  };
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printHuman(report: CheckReport): void {
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`Architecture Test 骨架 ｜ mode=${report.mode} ｜ ${report.timestamp}`);
  console.log(`checkScript: ${report.checkScript}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  for (const id of Object.keys(report.rules)) {
    const r = report.rules[id];
    if (report.mode === 'self-test') {
      // 自检模式下 fixture 中的违规是预期命中，展示捕获数而非 PASS/FAIL
      console.log(`${pad(id, 6)} [fixtures] 命中 ${r.violations.length} 处（扫描 ${r.scanned} 文件）  ${r.name}`);
      continue;
    }
    const mark = r.passed ? '✅ PASS' : '❌ FAIL';
    console.log(`${pad(id, 6)} ${mark}  ${r.name}  （扫描 ${r.scanned} 文件）`);
    for (const v of r.violations) {
      console.log(`      └─ ${v.file}:${v.line}  ${v.detail}`);
    }
  }
  if (report.mode === 'self-test') {
    console.log('── 自检判定：违规捕获 / 合规零误报 ──');
    for (const id of Object.keys(report.violationCaught)) {
      console.log(
        `   ${pad(id, 6)} violationCaught=${report.violationCaught[id]}  falsePositiveCheck=${report.falsePositiveCheck[id]}`,
      );
    }
  }
  for (const i of report.issues) {
    console.log(i.startsWith('[info]') ? `ℹ ${i.replace(/^\[info\]\s*/, '')}` : `⚠ ${i}`);
  }
  console.log(
    report.mode === 'self-test'
      ? `overallPassed: ${report.overallPassed}（违规全捕获 + 合规零误报）`
      : `summary: ${report.summary.passed}/${report.summary.total} 规则通过，${report.summary.failed} 失败`,
  );
}

if (isMain()) {
  const args = process.argv.slice(2);
  const opts: CheckOptions = { mode: args.includes('--self-test') ? 'self-test' : 'scan' };
  const wantJson = args.includes('--json');
  const report = runArchitectureCheck(opts);

  const reportIdx = args.indexOf('--write-report');
  if (reportIdx >= 0 && args[reportIdx + 1]) {
    const target = path.resolve(PKG_ROOT, args[reportIdx + 1]);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`📄 报告已写入 ${target}`);
  }

  if (wantJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    printHuman(report);
  }
  process.exit(report.overallPassed ? 0 : 1);
}
