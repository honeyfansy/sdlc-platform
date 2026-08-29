#!/usr/bin/env node
/**
 * S0-5 契约回归测试 — 契约签名兼容性 + fixtures 校验 + 版本管理 + 破坏性变更检测
 *
 * 用法（在 packages/contracts 下，或通过根目录 pnpm contract:* 命令）：
 *   node scripts/contract-regression.ts                          # 全量回归（默认）
 *   node scripts/contract-regression.ts --update-snapshots       # 从当前 schemas 重建基线快照
 *   node scripts/contract-regression.ts --bump minor|major|patch # 递增 contractVersion 并重建基线快照
 *   node scripts/contract-regression.ts --simulate               # 破坏性变更模拟自检（改必填为可选等）
 *   node scripts/contract-regression.ts --schemas <dir>          # 对比指定 schema 目录（CI/PR 用）
 *   node scripts/contract-regression.ts --json                   # 输出机器可读 JSON 报告
 *   node scripts/contract-regression.ts --simulate --json        # 模拟自检 + JSON 报告
 *
 * 退出码：0 = 全部通过；1 = 存在破坏性变更 或 fixtures 校验失败；2 = 参数/环境错误。
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, rmSync, cpSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { ContractValidator } from '../src/validate.ts';
import { extractSignature, compareSignatures } from './lib/signature.ts';
import type { SignatureChange, CompareResult } from './lib/signature.ts';
import { recommendBump, bumpVersion } from './lib/version.ts';
import type { BumpLevel } from './lib/version.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const SCHEMAS_DIR = path.join(PKG_ROOT, 'src', 'schemas');
const FIXTURES_DIR = path.join(PKG_ROOT, 'src', 'fixtures');
const SNAPSHOTS_ROOT = path.join(PKG_ROOT, 'src', 'snapshots');
const REPORTS_DIR = path.join(PKG_ROOT, 'reports');

const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')) as { contractVersion?: string };

/** 解析 CLI 参数 */
function parseArgs(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

/** 列出 schema 文件名（排序） */
function listSchemaFiles(dir: string): string[] {
  if (!existsSync(dir)) throw new Error(`schema 目录不存在: ${dir}`);
  return readdirSync(dir).filter((f) => f.endsWith('.schema.json')).sort();
}

/** 读取并解析 JSON 文件 */
function readJson(p: string): Record<string, unknown> {
  return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
}

/** 加载 fixture 文件（<schema>.fixtures.json） */
interface FixturesFile {
  valid: unknown[];
  invalid: unknown[];
}

function loadFixtures(fixturesDir: string, schemaFile: string): FixturesFile | null {
  const name = schemaFile.replace(/\.schema\.json$/, '');
  const p = path.join(fixturesDir, `${name}.fixtures.json`);
  if (!existsSync(p)) return null;
  const raw = readJson(p) as { valid?: unknown[]; invalid?: unknown[] };
  return { valid: raw.valid ?? [], invalid: raw.invalid ?? [] };
}

/** 运行 fixtures 校验（合法通过、非法被拒） */
function runFixtures(schemasDir: string, fixturesDir: string) {
  const validator = new ContractValidator(schemasDir);
  const schemaFiles = listSchemaFiles(schemasDir);
  const details: {
    schema: string;
    validTotal: number;
    validPassed: number;
    invalidTotal: number;
    invalidRejected: number;
    failures: string[];
  }[] = [];
  let validTotal = 0, validPassed = 0, invalidTotal = 0, invalidRejected = 0;

  for (const f of schemaFiles) {
    const fx = loadFixtures(fixturesDir, f);
    if (!fx) continue;
    const rec = { schema: f, validTotal: fx.valid.length, validPassed: 0, invalidTotal: fx.invalid.length, invalidRejected: 0, failures: [] as string[] };
    for (const sample of fx.valid) {
      validTotal++;
      const r = validator.validate(f, sample);
      if (r.valid) {
        rec.validPassed++;
        validPassed++;
      } else {
        rec.failures.push(`合法样例被拒: ${JSON.stringify(sample).slice(0, 120)} → ${r.issues[0]?.keyword ?? '?'} @${r.issues[0]?.instancePath ?? '?'}`);
      }
    }
    for (const sample of fx.invalid) {
      invalidTotal++;
      const r = validator.validate(f, sample);
      if (!r.valid) {
        rec.invalidRejected++;
        invalidRejected++;
      } else {
        rec.failures.push(`非法样例被放行: ${JSON.stringify(sample).slice(0, 120)}`);
      }
    }
    details.push(rec);
  }
  const ok = validPassed === validTotal && invalidRejected === invalidTotal;
  return { ok, validTotal, validPassed, invalidTotal, invalidRejected, details };
}

/** 为单个 schema 生成签名快照文件 */
function snapshotFor(schemaFile: string, schemaDir: string, version: string) {
  const schema = readJson(path.join(schemaDir, schemaFile));
  return {
    contractVersion: version,
    schema: schemaFile,
    capturedAt: new Date().toISOString(),
    signature: extractSignature(schema),
  };
}

/** 重建基线快照：src/snapshots/<version>/ */
function updateSnapshots(schemasDir: string, version: string) {
  const dir = path.join(SNAPSHOTS_ROOT, version);
  mkdirSync(dir, { recursive: true });
  let n = 0;
  for (const f of listSchemaFiles(schemasDir)) {
    writeFileSync(path.join(dir, f.replace(/\.schema\.json$/, '.snapshot.json')), JSON.stringify(snapshotFor(f, schemasDir, version), null, 2) + '\n');
    n++;
  }
  return { dir, count: n };
}

/** 读取基线快照（<version>/<schema>.snapshot.json） */
function loadBaseline(version: string, schemaFile: string): { contractVersion: string; schema: string; signature: ReturnType<typeof extractSignature> } | null {
  const p = path.join(SNAPSHOTS_ROOT, version, schemaFile.replace(/\.schema\.json$/, '.snapshot.json'));
  if (!existsSync(p)) return null;
  const raw = readJson(p) as { contractVersion: string; schema: string; signature: ReturnType<typeof extractSignature> };
  return raw;
}

/** 找出已存在的基线版本（snapshots 根下的目录名，取最大版本） */
function findBaselineVersion(): string | null {
  if (!existsSync(SNAPSHOTS_ROOT)) return null;
  const versions = readdirSync(SNAPSHOTS_ROOT).filter((d) => /^\d+\.\d+\.\d+$/.test(d)).sort((a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
  });
  return versions.length > 0 ? versions[versions.length - 1] : null;
}

/** 全量回归：fixtures 校验 + 与基线签名对比 + 版本建议 */
function runRegression(schemasDir: string, fixturesDir: string, version: string) {
  const schemaFiles = listSchemaFiles(schemasDir);
  const baselineVersion = findBaselineVersion();
  const issues: string[] = [];

  // 1) fixtures 校验
  const fixtures = runFixtures(schemasDir, fixturesDir);

  // 2) 签名兼容性（与基线对比）
  const schemas: {
    name: string;
    verdict: CompareResult['verdict'] | 'no-baseline';
    changes: SignatureChange[];
  }[] = [];
  let breakingCount = 0, compatibleCount = 0, identicalCount = 0, noBaselineCount = 0;

  for (const f of schemaFiles) {
    const schema = readJson(path.join(schemasDir, f));
    const sig = extractSignature(schema);
    if (baselineVersion === null) {
      schemas.push({ name: f, verdict: 'no-baseline', changes: [] });
      noBaselineCount++;
      continue;
    }
    const base = loadBaseline(baselineVersion, f);
    if (!base) {
      schemas.push({ name: f, verdict: 'no-baseline', changes: [] });
      noBaselineCount++;
      continue;
    }
    const cmp = compareSignatures(base.signature, sig);
    schemas.push({ name: f, verdict: cmp.verdict, changes: cmp.changes });
    if (cmp.verdict === 'breaking') breakingCount++;
    else if (cmp.verdict === 'compatible') compatibleCount++;
    else identicalCount++;
  }

  if (baselineVersion === null) {
    issues.push('未找到基线快照（src/snapshots/<version>/）。首次运行请执行 pnpm contract:update-snapshots 生成基线。');
  } else if (breakingCount > 0 || compatibleCount > 0) {
    const level = recommendBump(breakingCount, compatibleCount, breakingCount + compatibleCount > 0);
    if (version === baselineVersion) {
      issues.push(`检测到签名变化（breaking=${breakingCount}, compatible=${compatibleCount}），但 contractVersion 仍为 ${version}。建议执行 pnpm contract:bump ${level} 递增版本并重建基线。`);
    }
  }

  const ok = fixtures.ok && breakingCount === 0 && noBaselineCount === 0;
  const recommended = recommendBump(breakingCount, compatibleCount, breakingCount + compatibleCount > 0);

  return { ok, version, baselineVersion, fixtures, schemas, breakingCount, compatibleCount, identicalCount, noBaselineCount, recommended, issues };
}

/** 破坏性变更模拟自检：改必填为可选 等场景必须被检测为破坏 */
interface Simulation {
  id: string;
  schema: string;
  mutation: string;
  expected: CompareResult['verdict'];
  detected: boolean;
  actualVerdict: CompareResult['verdict'];
  changes: SignatureChange[];
  ok: boolean;
}

function runSimulations(_version: string): Simulation[] {
  const results: Simulation[] = [];
  const baselineVersion = findBaselineVersion();
  if (baselineVersion === null) {
    throw new Error('模拟自检需要基线快照。请先执行 pnpm contract:update-snapshots 生成基线。');
  }

  /** 拷贝 schema 目录到临时目录，并对单个 schema 施加突变 */
  function mutateSchema(mutate: (schema: Record<string, unknown>) => void, schemaFile: string): string {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dlc-contract-sim-'));
    for (const f of listSchemaFiles(SCHEMAS_DIR)) {
      cpSync(path.join(SCHEMAS_DIR, f), path.join(tmp, f));
    }
    const p = path.join(tmp, schemaFile);
    const schema = readJson(p);
    mutate(schema);
    writeFileSync(p, JSON.stringify(schema, null, 2) + '\n');
    return tmp;
  }

  interface Case {
    id: string;
    schema: string;
    mutation: string;
    expected: CompareResult['verdict'];
    mutate: (schema: Record<string, unknown>) => void;
  }

  const cases: Case[] = [
    {
      id: 'required-to-optional',
      schema: 'stage-context.schema.json',
      mutation: '改必填为可选：将 traceId 从 required 移除',
      expected: 'breaking',
      mutate: (s) => { (s.required as string[]) = (s.required as string[]).filter((x) => x !== 'traceId'); },
    },
    {
      id: 'optional-to-required',
      schema: 'stage-context.schema.json',
      mutation: '改可选为必填：将 goalRef 加入 required',
      expected: 'breaking',
      mutate: (s) => { (s.required as string[]).push('goalRef'); },
    },
    {
      id: 'field-removed',
      schema: 'failure.schema.json',
      mutation: '删除字段：移除 reason 属性',
      expected: 'breaking',
      mutate: (s) => { delete (s.properties as Record<string, unknown>).reason; },
    },
    {
      id: 'type-changed',
      schema: 'metrics.schema.json',
      mutation: '改类型：tokens 由 integer 改为 string',
      expected: 'breaking',
      mutate: (s) => { ((s.properties as Record<string, unknown>).tokens as Record<string, unknown>).type = 'string'; },
    },
    {
      id: 'enum-shrunk',
      schema: 'depends-on.schema.json',
      mutation: '收缩枚举：waitFor 仅保留 all',
      expected: 'breaking',
      mutate: (s) => { ((s.properties as Record<string, unknown>).waitFor as Record<string, unknown>).enum = ['all']; },
    },
    {
      id: 'constraint-tightened',
      schema: 'metrics.schema.json',
      mutation: '收紧约束：tokens minimum 0 → 10',
      expected: 'breaking',
      mutate: (s) => { ((s.properties as Record<string, unknown>).tokens as Record<string, unknown>).minimum = 10; },
    },
    {
      id: 'enum-expanded',
      schema: 'stage-state.schema.json',
      mutation: '扩张枚举：status 新增 paused',
      expected: 'compatible',
      mutate: (s) => { ((s.properties as Record<string, unknown>).status as Record<string, unknown>).enum = [...((s.properties as Record<string, unknown>).status as { enum: string[] }).enum, 'paused']; },
    },
    {
      id: 'field-added-optional',
      schema: 'stage-state.schema.json',
      mutation: '新增可选字段：新增 note 字段',
      expected: 'compatible',
      mutate: (s) => { ((s.properties as Record<string, unknown>) as Record<string, unknown>).note = { type: 'string' }; },
    },
  ];

  for (const c of cases) {
    const tmp = mutateSchema(c.mutate, c.schema);
    try {
      const schema = readJson(path.join(tmp, c.schema));
      const base = loadBaseline(baselineVersion, c.schema);
      if (!base) throw new Error(`基线缺失: ${c.schema}`);
      const cmp = compareSignatures(base.signature, extractSignature(schema));
      const detected = c.expected === 'breaking' ? cmp.verdict === 'breaking' : cmp.verdict !== 'breaking';
      results.push({
        id: c.id,
        schema: c.schema,
        mutation: c.mutation,
        expected: c.expected,
        detected,
        actualVerdict: cmp.verdict,
        changes: cmp.changes,
        ok: detected,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return results;
}

/** 递增 contractVersion 并重建基线快照 */
function bumpContractVersion(level: Exclude<BumpLevel, 'none'>): { oldVersion: string; newVersion: string; snapshots: { dir: string; count: number } } {
  const current = pkg.contractVersion ?? '1.0.0';
  const next = bumpVersion(current, level);
  pkg.contractVersion = next;
  writeFileSync(path.join(PKG_ROOT, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const snapshots = updateSnapshots(SCHEMAS_DIR, next);
  return { oldVersion: current, newVersion: next, snapshots };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const args = parseArgs(process.argv.slice(2));
const version = typeof args.version === 'string' ? args.version : pkg.contractVersion ?? '1.0.0';

function main(): number {
  // --update-snapshots：重建基线
  if (args['update-snapshots'] === true) {
    const snap = updateSnapshots(SCHEMAS_DIR, version);
    console.log(`[contract-regression] 基线快照已重建: ${snap.dir}（${snap.count} 个 schema，contractVersion=${version}）`);
    return 0;
  }

  // --bump：递增版本 + 重建基线
  if (typeof args.bump === 'string' && ['major', 'minor', 'patch'].includes(args.bump)) {
    const r = bumpContractVersion(args.bump as Exclude<BumpLevel, 'none'>);
    console.log(`[contract-regression] contractVersion ${r.oldVersion} → ${r.newVersion}（${args.bump}）`);
    console.log(`[contract-regression] 基线快照已重建: ${r.snapshots.dir}（${r.snapshots.count} 个 schema）`);
    return 0;
  }

  // --simulate：破坏性变更模拟自检
  if (args['simulate'] === true) {
    const sims = runSimulations(version);
    const allOk = sims.every((s) => s.ok);
    if (args.json !== true) {
      for (const s of sims) {
        console.log(`  [${s.ok ? '✔' : '✘'}] ${s.id} — 期望 ${s.expected}, 实际 ${s.actualVerdict}（检测=${s.detected}）— ${s.mutation}`);
        if (!s.ok) {
          for (const c of s.changes.slice(0, 5)) console.log(`      → ${c.path} [${c.kind}] ${c.detail}`);
        }
      }
      console.log(`\n[contract-regression] 破坏性变更模拟: ${sims.filter((s) => s.ok).length}/${sims.length} 通过 ${allOk ? '✔' : '✘'}`);
    }
    if (args.json === true) {
      console.log(JSON.stringify({
        compatCheck: { status: 'simulate', baselineVersion: findBaselineVersion(), currentVersion: version },
        fixtures: null,
        regressionScript: 'packages/contracts/scripts/contract-regression.ts',
        breakingChangeDetected: sims.map((s) => ({ id: s.id, schema: s.schema, mutation: s.mutation, expected: s.expected, actualVerdict: s.actualVerdict, detected: s.detected, changes: s.changes })),
        issues: allOk ? [] : [`模拟自检 ${sims.length - sims.filter((s) => s.ok).length} 项未达预期`],
      }, null, 2));
    }
    return allOk ? 0 : 1;
  }

  // 默认：全量回归（可指定 schema/fixtures 目录，供 CI/PR 对比）
  const schemasDir = typeof args.schemas === 'string' ? path.resolve(PKG_ROOT, args.schemas) : SCHEMAS_DIR;
  const fixturesDir = typeof args.fixtures === 'string' ? path.resolve(PKG_ROOT, args.fixtures) : FIXTURES_DIR;
  const report = runRegression(schemasDir, fixturesDir, version);

  // 输出摘要（--json 模式只输出机器可读 JSON）
  const summaryLines: string[] = [];
  summaryLines.push(`[contract-regression] contractVersion = ${report.version} | 基线 = ${report.baselineVersion ?? '（无）'}`);
  summaryLines.push(`[contract-regression] fixtures: 合法 ${report.fixtures.validPassed}/${report.fixtures.validTotal} 通过, 非法 ${report.fixtures.invalidRejected}/${report.fixtures.invalidTotal} 被拒`);
  summaryLines.push(`[contract-regression] 签名兼容: identical=${report.identicalCount}, compatible=${report.compatibleCount}, breaking=${report.breakingCount}, no-baseline=${report.noBaselineCount}`);
  summaryLines.push(`[contract-regression] 版本建议: ${report.recommended}${report.recommended !== 'none' ? `（当前 ${report.version} → ${report.recommended === 'major' ? bumpVersion(report.version, 'major') : report.recommended === 'minor' ? bumpVersion(report.version, 'minor') : bumpVersion(report.version, 'patch')}）` : ''}`);
  for (const c of report.schemas.filter((s) => s.verdict === 'breaking')) {
    summaryLines.push(`  ✘ [breaking] ${c.name}`);
    for (const ch of c.changes.slice(0, 6)) summaryLines.push(`      → ${ch.path} [${ch.kind}] ${ch.detail}`);
  }
  for (const c of report.schemas.filter((s) => s.verdict === 'compatible')) {
    summaryLines.push(`  ! [compatible] ${c.name}`);
    for (const ch of c.changes.slice(0, 4)) summaryLines.push(`      → ${ch.path} [${ch.kind}] ${ch.detail}`);
  }
  for (const i of report.issues) summaryLines.push(`  ! ${i}`);
  for (const d of report.fixtures.details.filter((x) => x.failures.length > 0)) {
    for (const f of d.failures) summaryLines.push(`  ✘ [fixtures] ${d.schema}: ${f}`);
  }

  // 机器可读报告
  const jsonReport = {
    compatCheck: {
      baselineVersion: report.baselineVersion,
      currentVersion: report.version,
      status: report.breakingCount > 0 ? 'fail' : report.compatibleCount > 0 ? 'warning' : 'pass',
      schemaCount: report.schemas.length,
      verdicts: {
        identical: report.identicalCount,
        compatible: report.compatibleCount,
        breaking: report.breakingCount,
        noBaseline: report.noBaselineCount,
      },
      recommendedBump: report.recommended,
      schemas: report.schemas,
    },
    fixtures: {
      status: report.fixtures.ok ? 'pass' : 'fail',
      schemaCount: report.fixtures.details.length,
      valid: { total: report.fixtures.validTotal, passed: report.fixtures.validPassed, failed: report.fixtures.validTotal - report.fixtures.validPassed },
      invalid: { total: report.fixtures.invalidTotal, rejected: report.fixtures.invalidRejected, accepted: report.fixtures.invalidTotal - report.fixtures.invalidRejected },
      details: report.fixtures.details,
    },
    regressionScript: 'packages/contracts/scripts/contract-regression.ts',
    breakingChangeDetected: report.breakingCount > 0,
    issues: report.issues,
  } as const;

  if (args.json === true) {
    console.log(JSON.stringify(jsonReport, null, 2));
  } else {
    for (const l of summaryLines) console.log(l);
    mkdirSync(REPORTS_DIR, { recursive: true });
    writeFileSync(path.join(REPORTS_DIR, 'contract-regression.json'), JSON.stringify(jsonReport, null, 2) + '\n');
    console.log(`\n[contract-regression] 报告已写入 reports/contract-regression.json`);
  }

  return report.ok ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error(`[contract-regression] 错误: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 2;
}
