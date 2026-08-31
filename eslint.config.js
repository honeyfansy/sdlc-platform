/**
 * S0-3 monorepo eslint 配置（flat config，ESLint 10）
 *
 * 核心：自定义规则 dlc/no-cross-package-imports —— 落地契约冻结方案-S0 §五 AT-1：
 *   orc-* / api / worker 只能 import @dlc/contracts，禁跨包引用（orc-gate 不能 import orc-artifact）。
 *   补充：相对导入越出本包目录同样拦截（跨包访问必须走 @dlc/* 公共入口）。
 *
 * 与 S0-4 scripts/architecture-check.ts 的 AT-1 矩阵一致（S0-4 额外预留了
 * @dlc/contracts-internal 白名单：待该包创建后，在本文件 DEP_RULES 中追加即可）。
 */
import path from 'node:path';
import tseslint from 'typescript-eslint';

const DLCSCOPE = '@dlc/';

/**
 * 依赖边界矩阵：packages/<dir> → 允许 import 的 @dlc/* 子包名（空数组 = 叶子包，禁止一切 @dlc/*）。
 * 注意：键是 packages/ 下的目录名，不是 npm 包名（@dlc/<dir>）。
 */
const DEP_RULES = {
  contracts: [], // 叶子包：禁止 import 任何 @dlc/*
  'contracts-internal': ['contracts'], // 编排层内部接缝（纯类型）：只依赖数据契约
  observability: ['contracts', 'contracts-internal'], // M-XCUT-01 实现 Observability 接缝
  'orc-flow': ['contracts', 'contracts-internal'],
  'orc-gate': ['contracts', 'contracts-internal'],
  'orc-human': ['contracts', 'contracts-internal'],
  'orc-artifact': ['contracts', 'contracts-internal'],
  'orc-config': ['contracts', 'contracts-internal'],
  'quality-archive': ['contracts', 'contracts-internal'], // M-QA-01 质量档案：叶子包，只 import 契约
  'baseline-scripts': ['contracts'], // G-17 度量基线脚本：叶子包，只 import 契约
  'prompt-library': ['contracts', 'contracts-internal'], // G-08 prompt 模板库：叶子包，只 import 契约
  'knowledge-base': ['contracts', 'contracts-internal'], // G-01 知识库：叶子包，只 import 契约
  'toolkit': ['contracts'], // #12 工具包 v1：叶子包，只 import 契约
  'org': [], // 组织与需求管理域（应用层业务域，叶子包：纯 TS + pg，不依赖任何 @dlc/*）
  'plugin-runtime': ['contracts', 'contracts-internal', 'tool-client', 'observability', 'orc-artifact', 'orc-gate', 'orc-flow', 'orc-config', 'orc-human'], // Cordis 插件运行时：seam Provider + 编排层装配插件
  'tool-client': ['contracts', 'contracts-internal'], // M-TOOL-01 边车 HTTP 客户端共享包（叶子：只依赖数据契约 + 接缝类型）
  api: ['contracts', 'contracts-internal', 'orc-flow', 'orc-gate', 'orc-human', 'orc-artifact', 'orc-config', 'quality-archive', 'prompt-library', 'knowledge-base', 'observability', 'tool-client', 'org', 'worker'], // 组合根：依赖注入接线所有编排模块；#3 Temporal 统一（api 组合根可 import worker 的 TemporalFlowEngine）
  worker: ['contracts', 'contracts-internal', 'orc-flow', 'orc-gate', 'orc-human', 'orc-artifact', 'orc-config', 'observability', 'tool-client', 'org'], // 组合根：Temporal worker 装配
};

const PKG_RE = /[\\/]packages[\\/]([^\\/]+)[\\/]/;

const noCrossPackageImports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '依赖边界（AT-1）：packages/ 内各包只能 import 白名单内的 @dlc/* 包；相对导入不得越出本包目录',
    },
    messages: {
      crossPackage:
        "包 '{{pkg}}' 不能 import '{{source}}'。AT-1 依赖边界：{{pkg}} 仅允许 {{allowed}}。",
      relativeEscape:
        "包 '{{pkg}}' 的 import '{{source}}' 越出本包目录。跨包访问必须走 @dlc/* 公共入口（AT-1）。",
    },
  },
  create(context) {
    const filename = context.filename; // ESLint 10：context.getFilename() 已移除
    const m = PKG_RE.exec(filename);
    if (!m) return {}; // 不在 packages/<name>/ 下（根配置/脚本等），不适用
    const pkg = m[1];
    if (!Object.prototype.hasOwnProperty.call(DEP_RULES, pkg)) return {};
    const allowed = new Set(DEP_RULES[pkg].map((n) => DLCSCOPE + n));
    const pkgRoot = filename.slice(0, m.index) + '/packages/' + pkg + '/';

    const checkSource = (source, node) => {
      if (!source) return;
      if (source.startsWith(DLCSCOPE)) {
        if (!allowed.has(source)) {
          context.report({
            node,
            messageId: 'crossPackage',
            data: {
              pkg,
              source,
              allowed: allowed.size > 0 ? [...allowed].join(', ') : '（无，禁止一切 @dlc/* 导入）',
            },
          });
        }
        return;
      }
      if (source.startsWith('.') && !filename.includes('node_modules')) {
        const resolved = path.normalize(path.join(path.dirname(filename), source));
        if (!resolved.startsWith(pkgRoot)) {
          context.report({ node, messageId: 'relativeEscape', data: { pkg, source } });
        }
      }
    };

    return {
      ImportDeclaration(node) {
        checkSource(node.source.value, node.source);
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkSource(node.source.value, node.source);
      },
      ExportAllDeclaration(node) {
        checkSource(node.source.value, node.source);
      },
      CallExpression(node) {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          node.arguments.length === 1 &&
          node.arguments[0].type === 'Literal' &&
          typeof node.arguments[0].value === 'string'
        ) {
          checkSource(node.arguments[0].value, node.arguments[0]);
        }
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/src/generated/**',
      '**/at-fixtures/**', // S0-4 AT 自检样例：内含故意违规/合规样本，不参与 lint
      'apps/**', // 前端工程（Umi Max，独立 npm 工程，自带 .eslintrc.js，不被根 eslint 管）
    ],
  },
  ...tseslint.configs.recommended.map((c) => ({ ...c, files: ['**/*.ts'] })),
  {
    files: ['**/*.ts'],
    plugins: {
      dlc: { rules: { 'no-cross-package-imports': noCrossPackageImports } },
    },
    rules: {
      'dlc/no-cross-package-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
    },
  },
);
