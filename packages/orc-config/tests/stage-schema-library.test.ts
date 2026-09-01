/**
 * C1 默认阶段 schema 定义：7 个核心阶段各一套（prepare/requirement/architecture/develop/code-review/test/document），
 * schemaContent 为简化 JSON Schema（字段中文 title）；getDefaultStageSchema 按 stageId 命中，
 * 未定义阶段返回 undefined（引擎旁路）。
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_STAGE_SCHEMAS,
  getDefaultStageSchema,
} from '../src/stage-schema-library.js';

/** C1 默认 schema 覆盖的 7 个核心阶段（与任务清单一致，不含 test-strategy/test-case/cicd）。 */
const STAGE_IDS = ['prepare', 'requirement', 'architecture', 'develop', 'code-review', 'test', 'document'] as const;

describe('C1 默认阶段 schema 定义', () => {
  it('恰好 7 个核心阶段各一份默认 schema 定义', () => {
    expect(DEFAULT_STAGE_SCHEMAS).toHaveLength(7);
    expect(DEFAULT_STAGE_SCHEMAS.map((s) => s.stageId).sort()).toEqual([...STAGE_IDS].sort());
  });

  it('每份定义字段完整（id/stageId/name/schemaContent/version）且 schemaContent 是合法 JSON Schema', () => {
    for (const def of DEFAULT_STAGE_SCHEMAS) {
      expect(def.id.length).toBeGreaterThan(0);
      expect(def.stageId.length).toBeGreaterThan(0);
      expect(def.name?.length).toBeGreaterThan(0);
      expect(def.version).toBe('v1.0.0');
      // schemaContent 必须是可解析的 JSON Schema：object 根 + 字段带中文 title
      const schema = JSON.parse(def.schemaContent) as {
        type?: string;
        title?: string;
        properties?: Record<string, { title?: string }>;
      };
      expect(schema.type, `阶段 ${def.stageId} schema 根应为 object`).toBe('object');
      const props = schema.properties ?? {};
      expect(Object.keys(props).length, `阶段 ${def.stageId} 应至少一个字段`).toBeGreaterThan(0);
      for (const [key, prop] of Object.entries(props)) {
        expect(
          typeof prop.title === 'string' && prop.title.length > 0,
          `阶段 ${def.stageId} 字段 ${key} 缺中文 title`,
        ).toBe(true);
      }
    }
  });

  it('getDefaultStageSchema 命中每个阶段且返回同一实例引用', () => {
    for (const stageId of STAGE_IDS) {
      const def = getDefaultStageSchema(stageId);
      expect(def, `阶段 ${stageId} 应有默认 schema`).toBeDefined();
      expect(def!.stageId).toBe(stageId);
      expect(def).toBe(DEFAULT_STAGE_SCHEMAS.find((s) => s.stageId === stageId));
    }
  });

  it('getDefaultStageSchema 对未定义阶段返回 undefined（引擎旁路不阻断）', () => {
    expect(getDefaultStageSchema('test-strategy')).toBeUndefined();
    expect(getDefaultStageSchema('test-case')).toBeUndefined();
    expect(getDefaultStageSchema('cicd')).toBeUndefined();
    expect(getDefaultStageSchema('unknown-stage')).toBeUndefined();
  });

  it('schemaContent 字段与 C1 各阶段任务清单对应（抽查字段集合）', () => {
    const fields = (stageId: string): string[] =>
      Object.keys(JSON.parse(getDefaultStageSchema(stageId)!.schemaContent).properties as object);
    expect(fields('prepare')).toEqual(expect.arrayContaining(['goal', 'scope', 'assumptions', 'risks']));
    expect(fields('requirement')).toEqual(expect.arrayContaining(['userStories', 'acceptanceCriteria', 'conflicts']));
    // architecture 与已冻结 ArchitectureSchema 对齐：工程/git 仓库/分支/测试依赖/构建命令/author
    expect(fields('architecture')).toEqual(
      expect.arrayContaining(['projectId', 'repo', 'branch', 'services', 'buildCommand', 'author']),
    );
    expect(fields('develop')).toEqual(expect.arrayContaining(['codeStructure', 'interfaces', 'dependencies', 'changedFiles']));
    expect(fields('code-review')).toEqual(expect.arrayContaining(['reviewFocus', 'requirementMapping', 'checklist']));
    expect(fields('test')).toEqual(expect.arrayContaining(['testScope', 'coverageThresholds', 'releaseCriteria']));
    expect(fields('document')).toEqual(expect.arrayContaining(['archiveChecklist', 'targetRepo', 'archivedFiles']));
  });
});
