# ai-dlc-l2 Web 前端（B3 应用层）

> ai-dlc-l2 SDLC 平台前端工程，基于 [@umijs/max](https://umijs.org/)（Umi Max 4）+ React 18 + Ant Design 5 + TypeScript 构建。
> 作为 B3 应用层直连后端控制面 `@dlc/api`（Fastify），无 BFF 中间聚合层。

## 技术栈

- **框架**: [@umijs/max](https://umijs.org/docs/max/introduce)（Umi 4 企业级功能集：antd / access / model / initialState / request / layout 插件）
- **UI**: [Ant Design](https://ant.design/) 5 + [ProComponents](https://procomponents.ant.design/)（`@ant-design/pro-components`）
- **Hooks**: [ahooks](https://ahooks.js.org/)
- **请求**: Umi Max `request`（axios 封装），统一封装见 `src/utils/request.ts`
- **包管理**: npm（本工程独立 npm 工程，不使用 pnpm）
- **Node**: volta 固定 `20.0.0`

## 目录结构

```bash
apps/web
├── .umirc.ts              # Umi 配置（插件 + routes + define 注入 DLC_API_BASE）
├── package.json
└── src/
    ├── access.ts          # 权限定义（Umi Access 插件）
    ├── app.ts             # 运行时配置（getInitialState / layout，header 挂 TagSwitcher）
    ├── components/
    │   └── TagSwitcher.tsx  # 多环境路由 tag 切换组件
    ├── constants/
    │   └── index.ts       # 全局常量（APP_NAME / DEFAULT_API_BASE）
    ├── pages/
    │   ├── Dashboard/     # 看板（契约#6 pipeline.json 数据协议）
    │   ├── Approvals/     # 审批台（approve / reject / retry-stage 命令）
    │   ├── Artifacts/     # 产物库（契约#2 ArtifactRef）
    │   └── Config/        # 配置台（F-1000 FlowTemplate）
    ├── services/
    │   └── typings.d.ts   # 前端最小契约类型（对齐 packages/contracts generated/types.ts）
    └── utils/
        └── request.ts     # 直连 @dlc/api 的请求封装（baseURL 读取 DLC_API_BASE）
```

## 快速开始

```bash
# 环境：Node 20+（volta 已固定 20.0.0）
npm install
npm run dev        # 开发，默认 http://localhost:8000
npm run build      # 生产构建，产物输出到 dist/
```

## 后端地址配置（DLC_API_BASE）

前端直连后端控制面 `@dlc/api`（Fastify，默认端口 3000），无 BFF。

- 构建/启动时通过环境变量注入，默认 `http://localhost:3000`：

```bash
# 默认地址
npm run dev

# 指定后端地址
DLC_API_BASE=http://localhost:3000 npm run dev
DLC_API_BASE=http://localhost:3000 npm run build
```

- 注入方式：`.umirc.ts` 的 `define` 在构建期将 `process.env.DLC_API_BASE` 静态替换为实际值（未设置时回退默认值），业务代码统一经 `src/utils/request.ts` 读取，页面不得硬编码后端地址。

## 多环境路由（frontend_tag cookie）

固定域名下通过 cookie 区分多环境：

1. 在页面右上角 header 的 tag 输入框（`src/components/TagSwitcher.tsx`）输入环境 tag（如 `prod` / `staging`）；
2. 提交后种 cookie `frontend_tag=<tag>`（`path=/`，`max-age=86400`，即 1 天）并刷新页面，URL 不变；
3. 后端依据 `frontend_tag` cookie 将请求路由到对应环境；清除 cookie（输入空值或浏览器清除）即回到默认环境。

## 常用脚本

| 命令 | 说明 |
| :--- | :--- |
| `npm run dev` | 启动本地开发服务器（默认 8000 端口） |
| `npm run build` | 生产构建（`max build`），输出 `dist/` |
| `npm run setup` | 重新生成 Umi 内部文件（`.umi/`、tsconfig 等） |
| `npm run format` | prettier 全量格式化 |

## 开发约定

- 页面组件放 `src/pages/<Name>/index.tsx`，路由在 `.umirc.ts` 显式注册（name 用中文）。
- 后端契约变更后，请同步 `src/services/typings.d.ts`（仅抄前端用到的字段，不 import 后端包）。
- 保留 husky / lint-staged / prettier / stylelint 配置：提交前自动 lint + format。
