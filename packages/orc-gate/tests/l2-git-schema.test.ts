/**
 * 缺口⑨/⑩：工程+git+分支完整性 + ArchitectureSchema 结构化校验。
 *
 * 覆盖：
 * - checkGitEngineeringCompleteness 纯函数（缺口⑨）：repo/branch 缺失违规、完整通过、
 *   无架构 schema 声明违规、从 schema 直接推导
 * - validateArchitectureSchema 纯函数（缺口⑩）：必填字段（projectId/repo/branch）非空、
 *   repo 形如 git URL、非对象输入
 * - runL2 规则接入：git-engineering-completeness（默认 block / ':report-only' flag）+
 *   architecture-schema-valid（合法通过 / 字段违规 / 缺输入违规）
 */

import { describe, expect, it } from 'vitest';
import {
  checkGitEngineeringCompleteness,
  runL2,
  validateArchitectureSchema,
} from '../src/index.js';
import { makeArtifact } from './memory.js';

/** 合法 ArchitectureSchema（契约冻结字段：projectId/repo/branch 必填 + 可选 services/buildCommand/testCommand） */
const VALID_SCHEMA = {
  projectId: 'proj-p1',
  repo: 'git@github.com:dlc/ai-dlc-l2.git',
  branch: 'feature/l2-gate',
  services: ['api', 'db'],
  buildCommand: 'pnpm build',
  testCommand: 'pnpm test',
};

describe('checkGitEngineeringCompleteness — 工程+git+分支完整性（缺口⑨ 纯函数）', () => {
  it('schema 声明齐备（repo+branch 都有）→ complete=true，无违规', () => {
    const r = checkGitEngineeringCompleteness({ schema: VALID_SCHEMA });
    expect(r.complete).toBe(true);
    expect(r.missingSchemaDeclaration).toBe(false);
    expect(r.violations).toEqual([]);
  });

  it('调用方直接传 repo/branch（从产物解析）→ complete=true', () => {
    const r = checkGitEngineeringCompleteness({
      repo: 'https://github.com/dlc/ai-dlc-l2.git',
      branch: 'main',
      hasArchitectureSchema: true,
    });
    expect(r.complete).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('repo 缺失 → 违规「工程 git 未声明」（工程 git/分支不完整）', () => {
    const r = checkGitEngineeringCompleteness({
      schema: { projectId: 'proj-p1', branch: 'main' },
    });
    expect(r.complete).toBe(false);
    const msgs = r.violations.map((v) => v.message);
    expect(msgs.join(';')).toContain('工程 git 未声明');
    expect(msgs.join(';')).toContain('工程 git/分支不完整');
    expect(r.violations[0].code).toBe('missing-repo');
  });

  it('branch 缺失 → 违规「分支未声明」（工程 git/分支不完整）', () => {
    const r = checkGitEngineeringCompleteness({
      schema: { projectId: 'proj-p1', repo: 'git@github.com:dlc/ai-dlc-l2.git' },
    });
    expect(r.complete).toBe(false);
    const msgs = r.violations.map((v) => v.message);
    expect(msgs.join(';')).toContain('分支未声明');
    expect(r.violations[0].code).toBe('missing-branch');
  });

  it('repo 与 branch 同时缺失 → 两条违规', () => {
    const r = checkGitEngineeringCompleteness({
      schema: { projectId: 'proj-p1' },
    });
    expect(r.complete).toBe(false);
    expect(r.violations.map((v) => v.code).sort()).toEqual(['missing-branch', 'missing-repo']);
  });

  it('artifacts 里没有架构 schema 声明 → 违规「缺架构 schema 声明」', () => {
    const r = checkGitEngineeringCompleteness({ hasArchitectureSchema: false });
    expect(r.complete).toBe(false);
    expect(r.missingSchemaDeclaration).toBe(true);
    expect(r.violations.map((v) => v.code)).toEqual(['missing-schema-declaration']);
    expect(r.violations[0].message).toContain('缺少架构 schema 声明');
  });

  it('hasArchitectureSchema=false 不叠加 repo/branch 缺失（缺声明一条违规即完整表达）', () => {
    const r = checkGitEngineeringCompleteness({ hasArchitectureSchema: false });
    expect(r.violations).toHaveLength(1);
  });

  it('显式 repo/branch 优先于 schema 推导（调用方可传「架构 schema 或产物解析结果」任一种）', () => {
    const r = checkGitEngineeringCompleteness({
      schema: { repo: 'https://github.com/other/wrong.git', branch: 'wrong-branch' },
      repo: 'https://github.com/dlc/ai-dlc-l2.git',
      branch: 'main',
    });
    expect(r.complete).toBe(true);
  });
});

describe('validateArchitectureSchema — ArchitectureSchema 结构化校验（缺口⑩ 纯函数）', () => {
  it('合法 schema（必填字段非空 + repo 形如 git URL）→ 无违规', () => {
    expect(validateArchitectureSchema(VALID_SCHEMA)).toEqual([]);
    expect(validateArchitectureSchema({ projectId: 'p', repo: 'https://github.com/a/b.git', branch: 'main' })).toEqual(
      [],
    );
  });

  it('projectId 缺失或为空 → 违规 /projectId', () => {
    for (const s of [{ repo: 'https://github.com/a/b.git', branch: 'main' }, { projectId: '', repo: 'https://github.com/a/b.git', branch: 'main' }]) {
      const vs = validateArchitectureSchema(s);
      expect(vs.some((v) => v.path === '/projectId')).toBe(true);
    }
  });

  it('repo 缺失或为空 → 违规 /repo', () => {
    const vs = validateArchitectureSchema({ projectId: 'p', branch: 'main' });
    expect(vs.some((v) => v.path === '/repo' && v.message.includes('必填'))).toBe(true);
  });

  it('repo 非 git URL 形状 → 违规 /repo（形如 git URL）', () => {
    for (const bad of ['not-a-url', '/plain/path', 'github.com/a/b']) {
      const vs = validateArchitectureSchema({ projectId: 'p', repo: bad, branch: 'main' });
      expect(vs.some((v) => v.path === '/repo' && v.message.includes('不是合法的 git URL'))).toBe(true);
    }
    // URL 形式与 scp-like 形式都合法
    for (const ok of [
      'https://github.com/a/b.git',
      'http://git.example.com/a/b',
      'ssh://git@github.com/a/b.git',
      'git@github.com:dlc/ai-dlc-l2.git',
    ]) {
      expect(validateArchitectureSchema({ projectId: 'p', repo: ok, branch: 'main' })).toEqual([]);
    }
  });

  it('branch 缺失或为空 → 违规 /branch', () => {
    for (const s of [{ projectId: 'p', repo: 'https://github.com/a/b.git' }, { projectId: 'p', repo: 'https://github.com/a/b.git', branch: '' }]) {
      const vs = validateArchitectureSchema(s);
      expect(vs.some((v) => v.path === '/branch')).toBe(true);
    }
  });

  it('非对象输入（null/数组/字符串）→ 整体违规 /', () => {
    for (const bad of [null, [], 'arch', 42]) {
      const vs = validateArchitectureSchema(bad);
      expect(vs).toEqual([{ path: '/', message: '必须是对象（ArchitectureSchema）' }]);
    }
  });

  it('可选字段（services/buildCommand/testCommand）不强制', () => {
    expect(validateArchitectureSchema({ projectId: 'p', repo: 'git@github.com:a/b.git', branch: 'main' })).toEqual([]);
  });
});

describe('runL2 — git-engineering-completeness 规则（缺口⑨ 接入）', () => {
  it('repo/branch 齐备（schema 声明完整）→ 通过', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' })],
      stageInputs: [],
      rules: ['git-engineering-completeness'],
      gitEngineering: { schema: VALID_SCHEMA },
    });
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('repo 缺失 → 违规 + decision 空（GateChain 按 block，只严不松）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' })],
      stageInputs: [],
      rules: ['git-engineering-completeness'],
      gitEngineering: { schema: { projectId: 'proj-p1', branch: 'main' } },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('工程 git 未声明');
    expect(r.decision).toBeUndefined(); // 普通违规 → block
  });

  it('branch 缺失 → 违规「分支未声明」', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' })],
      stageInputs: [],
      rules: ['git-engineering-completeness'],
      gitEngineering: { repo: 'git@github.com:dlc/ai-dlc-l2.git', hasArchitectureSchema: true },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('分支未声明');
  });

  it('缺架构 schema 声明（默认）→ 违规 + decision 空（block）', () => {
    const r = runL2({
      artifacts: [makeArtifact()],
      stageInputs: [],
      rules: ['git-engineering-completeness'],
      gitEngineering: { hasArchitectureSchema: false },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('缺少架构 schema 声明');
    expect(r.decision).toBeUndefined();
  });

  it('缺架构 schema 声明 + ":report-only" 参数 → 违规标红但 decision=flag（不阻断）', () => {
    const r = runL2({
      artifacts: [makeArtifact()],
      stageInputs: [],
      rules: ['git-engineering-completeness:report-only'],
      gitEngineering: { hasArchitectureSchema: false },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('缺少架构 schema 声明');
    expect(r.decision).toBe('flag');
  });

  it('report-only 只豁免缺 schema 声明：repo 缺失仍 block（不被降级为 flag）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' })],
      stageInputs: [],
      rules: ['git-engineering-completeness:report-only'],
      gitEngineering: { schema: { projectId: 'proj-p1', branch: 'main' } }, // 有声明但缺 repo
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('工程 git 未声明');
    expect(r.decision).toBeUndefined(); // block
  });

  it('声明了规则但缺 gitEngineering 输入 → 违规（只严不松，无法验证即不通过）', () => {
    const r = runL2({
      artifacts: [makeArtifact()],
      stageInputs: [],
      rules: ['git-engineering-completeness'],
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('缺少 git 工程信息输入');
    expect(r.decision).toBeUndefined();
  });
});

describe('runL2 — architecture-schema-valid 规则（缺口⑩ 接入）', () => {
  it('合法 ArchitectureSchema → 通过', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' })],
      stageInputs: [],
      rules: ['architecture-schema-valid'],
      architectureSchema: VALID_SCHEMA,
    });
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('必填字段缺失 / repo 非 git URL → 逐条违规', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' })],
      stageInputs: [],
      rules: ['architecture-schema-valid'],
      architectureSchema: { projectId: '', repo: 'not-a-url' }, // 缺 branch
    });
    expect(r.passed).toBe(false);
    const v = r.violations.join(';');
    expect(v).toContain('/projectId');
    expect(v).toContain('/repo');
    expect(v).toContain('不是合法的 git URL');
    expect(v).toContain('/branch');
    expect(r.decision).toBeUndefined(); // 普通违规 → block
  });

  it('声明了规则但缺 architectureSchema 输入 → 违规（只严不松）', () => {
    const r = runL2({
      artifacts: [makeArtifact()],
      stageInputs: [],
      rules: ['architecture-schema-valid'],
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('缺少架构 schema 输入');
    expect(r.decision).toBeUndefined();
  });

  it('与其他 L2 规则共存：git 完整 + schema 合法 → 通过', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'arch-doc' }), makeArtifact({ artifactId: 'art-2', type: 'code' })],
      stageInputs: [],
      rules: ['git-engineering-completeness', 'architecture-schema-valid', 'required-artifact-types:arch-doc,code'],
      gitEngineering: { schema: VALID_SCHEMA },
      architectureSchema: VALID_SCHEMA,
    });
    expect(r.passed).toBe(true);
  });

  it('git 阻断违规优先于 report-only 语义：git block + schema 缺输入 → decision 空（block）', () => {
    const r = runL2({
      artifacts: [makeArtifact()],
      stageInputs: [],
      rules: ['git-engineering-completeness:report-only', 'architecture-schema-valid'],
      gitEngineering: { schema: { projectId: 'p', repo: 'https://github.com/a/b.git', branch: '' } }, // 缺 branch → 阻断
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('分支未声明');
    expect(r.decision).toBeUndefined(); // block（不被 report-only 降级）
  });
});
