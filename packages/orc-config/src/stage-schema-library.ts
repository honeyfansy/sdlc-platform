/**
 * C1 — 每阶段默认 schema 定义库（给 AI 的结构化定义：默认一套 + 负责人可覆盖）。
 *
 * 契约（已冻结，零变更）：StageSchemaDefinition { id, stageId, name?, schemaContent, author?, version? }，
 * schemaContent 为 JSON Schema 字符串（字段用中文 title 描述）。
 *
 * 本文件内置 7 个核心阶段各一套默认 schema（prepare/requirement/architecture/develop/code-review/test/document），
 * 是「默认一套」的底座；StageContext.stageSchema 由 orc-flow 经 stageSchemaSource
 * （组合根 compose.ts 接线）填充，供 sidecar 按定义交接结构化信息。
 *
 * 「负责人可覆盖」的数据源不在此处（组合根留 TODO：未来从模板快照随版本锁定，或从
 * org 侧读负责人自定义定义）—— 本文件只提供平台默认底座，覆盖源未接时回落默认。
 */
import type { StageSchemaDefinition } from '@dlc/contracts';

// ---- 各阶段默认 schemaContent（简化的 JSON Schema：object + 字段中文 title）----

/** prepare：目标/范围/假设/风险 */
const PREPARE_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "准备阶段产物",
  "description": "准备阶段给 AI 的结构化定义：目标/范围/假设/风险",
  "properties": {
    "goal": { "type": "string", "title": "目标", "description": "本次迭代/项目的核心目标" },
    "scope": { "type": "string", "title": "范围", "description": "本次要做的范围，含明确不做的事" },
    "assumptions": { "type": "array", "title": "假设", "description": "前提假设清单", "items": { "type": "string" } },
    "risks": {
      "type": "array",
      "title": "风险",
      "description": "风险登记：描述 + 等级",
      "items": {
        "type": "object",
        "properties": {
          "description": { "type": "string", "title": "风险描述" },
          "level": { "type": "string", "title": "等级", "enum": ["高", "中", "低"] }
        },
        "required": ["description"]
      }
    }
  },
  "required": ["goal", "scope", "assumptions", "risks"]
}`;

/** requirement：用户故事/验收标准/矛盾点 */
const REQ_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "需求阶段产物",
  "description": "需求阶段给 AI 的结构化定义：用户故事/验收标准/矛盾点",
  "properties": {
    "userStories": {
      "type": "array",
      "title": "用户故事",
      "items": {
        "type": "object",
        "properties": {
          "asA": { "type": "string", "title": "作为（角色）" },
          "iWant": { "type": "string", "title": "我想要（功能）" },
          "soThat": { "type": "string", "title": "以便（价值）" }
        },
        "required": ["asA", "iWant", "soThat"]
      }
    },
    "acceptanceCriteria": { "type": "array", "title": "验收标准", "items": { "type": "string" } },
    "conflicts": {
      "type": "array",
      "title": "矛盾点",
      "description": "需求条目之间的矛盾/冲突（供矛盾检测）",
      "items": {
        "type": "object",
        "properties": {
          "description": { "type": "string", "title": "矛盾描述" },
          "between": { "type": "array", "title": "涉及条目", "items": { "type": "string" } }
        },
        "required": ["description"]
      }
    }
  },
  "required": ["userStories", "acceptanceCriteria", "conflicts"]
}`;

/** architecture：工程/git 仓库/分支/测试依赖/构建命令/author（与已冻结 ArchitectureSchema 字段对齐） */
const ARCH_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "架构/设计阶段产物",
  "description": "架构/设计阶段给 AI 的结构化定义：工程/git 仓库/分支/测试依赖/构建命令",
  "properties": {
    "projectId": { "type": "string", "title": "工程", "description": "工程/项目 ID" },
    "repo": { "type": "string", "title": "git 仓库地址", "description": "AI 写代码前 clone" },
    "branch": { "type": "string", "title": "分支名", "description": "架构/设计文档里定义" },
    "services": { "type": "array", "title": "测试依赖", "description": "测试所需运行服务/依赖关系", "items": { "type": "string" } },
    "buildCommand": { "type": "string", "title": "构建命令", "description": "CI 构建命令" },
    "testCommand": { "type": "string", "title": "测试命令" },
    "author": { "type": "string", "title": "负责人", "description": "架构/设计阶段负责人用户名（C2：commit 作者）" }
  },
  "required": ["projectId", "repo", "branch"]
}`;

/** develop：代码结构/接口/依赖/变更文件清单 */
const DEV_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "开发阶段产物",
  "description": "开发阶段给 AI 的结构化定义：代码结构/接口/依赖/变更文件清单",
  "properties": {
    "codeStructure": { "type": "string", "title": "代码结构", "description": "本次变更的代码目录/模块结构说明" },
    "interfaces": {
      "type": "array",
      "title": "接口",
      "description": "新增/变更的接口定义",
      "items": {
        "type": "object",
        "properties": {
          "name": { "type": "string", "title": "接口名" },
          "method": { "type": "string", "title": "HTTP 方法", "enum": ["GET", "POST", "PUT", "DELETE", "PATCH"] },
          "path": { "type": "string", "title": "路径" },
          "summary": { "type": "string", "title": "说明" }
        },
        "required": ["name", "path"]
      }
    },
    "dependencies": {
      "type": "array",
      "title": "依赖",
      "items": {
        "type": "object",
        "properties": {
          "name": { "type": "string", "title": "依赖名" },
          "version": { "type": "string", "title": "版本" }
        },
        "required": ["name"]
      }
    },
    "changedFiles": { "type": "array", "title": "变更文件清单", "items": { "type": "string" } }
  },
  "required": ["codeStructure", "interfaces", "dependencies", "changedFiles"]
}`;

/** code-review：评审要点/对照需求与验收标准/检查清单 */
const CR_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "代码评审阶段产物",
  "description": "代码评审阶段给 AI 的结构化定义：评审要点/对照需求与验收标准/检查清单",
  "properties": {
    "reviewFocus": { "type": "array", "title": "评审要点", "items": { "type": "string" } },
    "requirementMapping": {
      "type": "array",
      "title": "对照需求与验收标准",
      "description": "每条需求/验收标准对应的实现与评审结论",
      "items": {
        "type": "object",
        "properties": {
          "requirement": { "type": "string", "title": "需求/验收标准" },
          "implementation": { "type": "string", "title": "实现对照" },
          "passed": { "type": "boolean", "title": "是否满足" }
        },
        "required": ["requirement", "passed"]
      }
    },
    "checklist": {
      "type": "array",
      "title": "检查清单",
      "items": {
        "type": "object",
        "properties": {
          "item": { "type": "string", "title": "检查项" },
          "passed": { "type": "boolean", "title": "是否通过" },
          "comment": { "type": "string", "title": "备注" }
        },
        "required": ["item"]
      }
    }
  },
  "required": ["reviewFocus", "requirementMapping", "checklist"]
}`;

/** test：测试范围/覆盖率门槛/放行阈值 */
const TEST_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "测试阶段产物",
  "description": "测试阶段给 AI 的结构化定义：测试范围/覆盖率门槛/放行阈值",
  "properties": {
    "testScope": { "type": "array", "title": "测试范围", "items": { "type": "string" } },
    "coverageThresholds": {
      "type": "object",
      "title": "覆盖率门槛",
      "properties": {
        "line": { "type": "number", "title": "行覆盖率（%）" },
        "branch": { "type": "number", "title": "分支覆盖率（%）" }
      }
    },
    "releaseCriteria": {
      "type": "object",
      "title": "放行阈值",
      "description": "测试放行门槛（覆盖率门禁方案 v1）",
      "properties": {
        "passRate": { "type": "number", "title": "成功率（%，100 才放行）" },
        "coverage": { "type": "number", "title": "总覆盖率（%）" },
        "criticalBugs": { "type": "integer", "title": "允许的严重缺陷数" }
      },
      "required": ["passRate"]
    }
  },
  "required": ["testScope", "coverageThresholds", "releaseCriteria"]
}`;

/** document：归档清单/目标仓库/归档文件列表 */
const DOC_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "title": "文档阶段产物",
  "description": "文档阶段给 AI 的结构化定义：归档清单/目标仓库/归档文件列表",
  "properties": {
    "archiveChecklist": { "type": "array", "title": "归档清单", "items": { "type": "string" } },
    "targetRepo": { "type": "string", "title": "目标仓库", "description": "文档归档的目标 git 仓库" },
    "archivedFiles": {
      "type": "array",
      "title": "归档文件列表",
      "items": {
        "type": "object",
        "properties": {
          "path": { "type": "string", "title": "文件路径" },
          "title": { "type": "string", "title": "文档标题" }
        },
        "required": ["path"]
      }
    }
  },
  "required": ["archiveChecklist", "targetRepo", "archivedFiles"]
}`;

/**
 * 默认 schema 定义（C1「默认一套」：7 个核心阶段各一份）。
 * 未含 test-prep/test-case/cicd（扩展阶段暂无默认 schema，getDefaultStageSchema 返回
 * undefined，引擎旁路不阻断）；新增阶段/字段属契约解冻后的事。
 */
export const DEFAULT_STAGE_SCHEMAS: readonly StageSchemaDefinition[] = [
  { id: 'stage-schema/prepare', stageId: 'prepare', name: '准备 schema', version: 'v1.0.0', schemaContent: PREPARE_SCHEMA },
  { id: 'stage-schema/requirement', stageId: 'requirement', name: '需求 schema', version: 'v1.0.0', schemaContent: REQ_SCHEMA },
  { id: 'stage-schema/architecture', stageId: 'architecture', name: '架构/设计 schema', version: 'v1.0.0', schemaContent: ARCH_SCHEMA },
  { id: 'stage-schema/develop', stageId: 'develop', name: '开发 schema', version: 'v1.0.0', schemaContent: DEV_SCHEMA },
  { id: 'stage-schema/code-review', stageId: 'code-review', name: '代码评审 schema', version: 'v1.0.0', schemaContent: CR_SCHEMA },
  { id: 'stage-schema/test', stageId: 'test', name: '测试 schema', version: 'v1.0.0', schemaContent: TEST_SCHEMA },
  { id: 'stage-schema/document', stageId: 'document', name: '文档 schema', version: 'v1.0.0', schemaContent: DOC_SCHEMA },
];

/** 默认 schema 定义按 stageId 索引（getDefaultStageSchema 的查找底表）。 */
const DEFAULT_STAGE_SCHEMA_BY_STAGE: ReadonlyMap<string, StageSchemaDefinition> = new Map(
  DEFAULT_STAGE_SCHEMAS.map((def) => [def.stageId, def]),
);

/**
 * C1：按 stageId 取默认 schema 定义 —— 组合根 stageSchemaSource（MVP 数据源）的载荷。
 * 未内置默认定义的阶段（test-prep/test-case/cicd 等）→ undefined（引擎旁路，不阻断）。
 * 「负责人可覆盖」的读取留组合根 TODO（模板快照 / org 侧覆盖），本函数只回默认底座。
 */
export function getDefaultStageSchema(stageId: string): StageSchemaDefinition | undefined {
  return DEFAULT_STAGE_SCHEMA_BY_STAGE.get(stageId);
}
