import { defineConfig } from '@umijs/max';

export default defineConfig({
  antd: {},
  access: {},
  model: {},
  initialState: {},
  request: {},
  layout: {
    title: 'ai-dlc-l2',
  },
  // dev 服务器绑定 0.0.0.0（可远程访问；访问控制交网络层防火墙/VPN，而非 127.0.0.1 锁死）
  devServer: {
    host: '0.0.0.0',
  },
  // 构建期注入后端控制面地址：process.env.DLC_API_BASE || http://localhost:3000
  define: {
    'process.env.DLC_API_BASE': JSON.stringify(
      process.env.DLC_API_BASE || 'http://localhost:3000',
    ),
  },
  routes: [
    {
      path: '/',
      redirect: '/dashboard',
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
  ],
  npmClient: 'npm',
});
