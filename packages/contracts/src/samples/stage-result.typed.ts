/**
 * S0-2 三端生成链 — TS 端编译期验证
 *
 * 目的：证明生成的 types.ts 可被真实业务代码引用，且 StageResult 的
 * 枚举 union / 必填字段 / 嵌套 $ref 链（ArtifactRef → MetaHeader 等）
 * 在编译期得到完整约束。
 *
 * 说明：JSON 文件 import 在 TS 中会放宽字符串字面量类型（status: string），
 * 因此这里用内联对象字面量做编译期断言（字面量类型 + 多余属性检查）；
 * 运行时校验由 ajv（src/validate.ts）对 src/samples/*.json 负责。
 *
 * 运行：npm run typecheck（tsc --noEmit -p tsconfig.generated.json）
 * 本文件仅作类型级验证，不产生运行时行为。
 */
import type { ArtifactRef, Metrics, StageResult } from '../generated/types.ts';

// 1) 内联字面量必须完整满足 StageResult（含枚举 union、$ref 链、必填字段）
const typedSample: StageResult = {
  status: 'SUCCESS',
  artifacts: [
    {
      artifactId: 'art-0001',
      type: 'test-case',
      stage: 'test-case',
      version: 'v1',
      uri: 'file:///artifacts/proj-p1/art-0001.json',
      checksum: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      producedBy: 'sidecar',
      metaHeader: {
        type: 'test-case',
        stage: 'test-case',
        generated_at: '2026-08-29T10:00:00Z',
        contractVersion: 'v1',
        based_on: { requirement: 'REQ-001' },
      },
    },
  ],
  gateReport: {
    l1: { passed: true, errors: [] },
    l2: { passed: true, violations: [] },
    l3: { score: 92, risk: 'low', flagged: false },
    decision: 'pass',
    decidedBy: 'l3',
    evidenceRef: 'gate/run-0001.json',
  },
  metrics: { tokens: 1234, durationMs: 4567, retries: 0 },
};

// 2) 直接使用生成类型构造对象（覆盖引用链 StageResult → ArtifactRef → MetaHeader）
const artifact: ArtifactRef = {
  artifactId: 'art-0003',
  type: 'arch-doc',
  stage: 'architecture',
  version: 'v2',
  uri: 'file:///artifacts/art-0003.md',
  checksum: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  metaHeader: {
    type: 'arch-doc',
    stage: 'architecture',
    generated_at: '2026-08-29T10:00:00Z',
    contractVersion: 'v1',
    based_on: { architecture: 'ADR-002' },
  },
};

const metrics: Metrics = { tokens: 88, durationMs: 123, retries: 0 };

const result: StageResult = {
  status: 'NEEDS_REVIEW',
  artifacts: [artifact],
  metrics,
};

// 3) 类型自检（编译期）：
//    枚举 union 应拒绝非法值 / 多余属性应报错 —— 以下为注释演示，取消注释即编译失败：
// const badStatus: StageResult = { ...typedSample, status: 'BOGUS' };
// const badChecksum: ArtifactRef = { ...artifact, checksum: 'short' };
// const extraProp: StageResult = { ...typedSample, unknownField: 1 };

export { typedSample, artifact, metrics, result };
