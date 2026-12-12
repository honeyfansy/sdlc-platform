import { defineConfig } from '@umijs/max';

// dev server 反向代理目标（@dlc/api）。默认本机 3000；远程部署时可覆盖为
// 同机 api 地址（api 绑定 0.0.0.0，故同机 localhost 即可，无需公网 IP）。
const apiTarget = process.env.DLC_API_TARGET || 'http://localhost:3000';

// ADR-002 行动 10：gitRef commit 外链（webUrl）推导基址可配置。
// 测试代码走独立测试仓、可能落在不同 GitLab 实例/组，clone 串里的 host 未必是
// 浏览器可直达的 web 基址（内网别名/协议差异等）。允许构建期用环境变量给出
// 按 clone host 的基址覆盖表（JSON 对象：{ "<repo clone host>": "<GitLab web origin>" }），
// 经下方 define 以字符串字面量注入运行时；空串 = 关闭（沿用 repo host 推导，零回归）。
// 例：DLC_GIT_WEB_BASE='{"gitlab.qa.internal":"https://gitlab.example.com"}'
const gitWebBaseRaw = process.env.DLC_GIT_WEB_BASE?.trim() || '';

export default defineConfig({
  antd: {},
  access: {},
  model: {},
  initialState: {},
  request: {},
  layout: {
    title: 'ai-dlc-l2',
  },
  // 构建期注入 gitRef webUrl 推导基址覆盖表（见上方 gitWebBaseRaw 说明；
  // 运行时读取端：src/utils/gitRef.ts）。umi 的 define 会对值做 JSON.stringify，
  // 故此处传原始字符串即可，产物中 __DLC_GIT_WEB_BASE__ 被替换为该字符串字面量。
  define: {
    __DLC_GIT_WEB_BASE__: gitWebBaseRaw,
  },
  // 前端同源相对路径 /api/... → 转发到 @dlc/api（生产由 nginx 承担同一职责）。
  // 前端代码不再烘焙主机 IP/域名，部署地址变化无需重建前端。
  // changeOrigin: false —— 保留原始 Host，api 据此动态推导钉钉回调地址（多主机适配）。
  proxy: {
    '/api': {
      target: apiTarget,
      changeOrigin: false,
    },
  },
  routes: [
    {
      path: '/',
      redirect: '/requirements',
    },
    {
      name: '需求',
      path: '/requirements',
      component: './Requirements',
    },
    {
      name: '团队管理',
      path: '/teams',
      component: './Teams',
    },
    {
      name: '协作空间',
      path: '/spaces',
      component: './Spaces',
    },
    {
      name: '权限策略',
      path: '/policies',
      component: './Policies',
    },
    {
      name: '组织变更单',
      path: '/change-requests',
      component: './ChangeRequests',
    },
    {
      name: 'Agent 配置',
      path: '/agent-profiles',
      component: './AgentProfile',
    },
    // 「看板」已并入需求详情「看板」Tab（按需求展示流程总览）
    // 「审批台」已并入需求详情「阶段评审」Tab（按需求查询阶段人工把关）
    {
      name: '配置台',
      path: '/config',
      component: './Config',
    },
    {
      name: 'Prompt 模板库',
      path: '/prompts',
      component: './Prompts',
    },
    {
      name: '知识库',
      path: '/knowledge',
      component: './Knowledge',
    },
    {
      name: '观测/日志',
      path: '/observability',
      component: './Observability',
    },
    {
      name: '度量看板',
      path: '/metrics',
      component: './Metrics',
    },
    {
      path: '/login',
      component: './Login',
      layout: false,
    },
  ],
  npmClient: 'npm',
});
