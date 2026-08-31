import { defineConfig } from '@umijs/max';

// dev server 反向代理目标（@dlc/api）。默认本机 3000；远程部署时可覆盖为
// 同机 api 地址（api 绑定 0.0.0.0，故同机 localhost 即可，无需公网 IP）。
const apiTarget = process.env.DLC_API_TARGET || 'http://localhost:3000';

export default defineConfig({
  antd: {},
  access: {},
  model: {},
  initialState: {},
  request: {},
  layout: {
    title: 'ai-dlc-l2',
  },
  // 前端同源相对路径 /api/... → 转发到 @dlc/api（生产由 nginx 承担同一职责）。
  // 前端代码不再烘焙主机 IP/域名，部署地址变化无需重建前端。
  proxy: {
    '/api': {
      target: apiTarget,
      changeOrigin: true,
    },
  },
  routes: [
    {
      path: '/',
      redirect: '/requirements',
    },
    {
      name: '需求列表',
      path: '/requirements',
      component: './Requirements',
    },
    {
      name: '团队管理',
      path: '/teams',
      component: './Teams',
    },
    {
      name: '看板',
      path: '/dashboard',
      component: './Dashboard',
    },
    {
      name: '审批台',
      path: '/approvals',
      component: './Approvals',
    },
    {
      name: '产物库',
      path: '/artifacts',
      component: './Artifacts',
    },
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
      name: '高危审批单',
      path: '/approval-tickets',
      component: './ApprovalTickets',
    },
    {
      name: '阶段文档',
      path: '/stage-documents',
      component: './StageDocuments',
    },
    {
      name: '校验历史',
      path: '/validation-history',
      component: './ValidationHistory',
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
