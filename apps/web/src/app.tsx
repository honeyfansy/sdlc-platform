// 运行时配置

import { history, type RequestConfig, type RequestOptions, type RunTimeLayoutConfig } from '@umijs/max';
import { App as AntdApp, Avatar, Dropdown, Space } from 'antd';
import { LogoutOutlined, UserOutlined } from '@ant-design/icons';
import { clearSession, loadCurrentUser, loadToken } from '@/utils/auth';
import type { User } from '@/services/org';

/**
 * 用 antd <App> 包裹整棵应用树，使 message/modal/notification 走 context
 * （antd v5 静态方法无 context，会告警且吃不到 ConfigProvider 主题）。
 */
export function rootContainer(container: React.ReactNode) {
  return <AntdApp>{container}</AntdApp>;
}

/**
 * 运行时请求配置（umi request 插件为 axios 版，拦截器签名以生成代码为准，
 * 见 src/.umi/plugin-request/request.ts 的类型 IResponseInterceptorTuple[]）：
 *  - requestInterceptors：数组元素为 axios 风格单参 (config) => config（arity=1）即可；
 *  - responseInterceptors：数组元素是「拦截器元组」，要么是单函数（仅 onFulfilled），
 *    要么是二元组 [onFulfilled, onRejected]。这里 401 处理是 onRejected，
 *    必须写成嵌套一层：[[onFulfilled, onRejected]]，扁平写法会把 onRejected
 *    误注册成 onFulfilled，成功响应也会被 Promise.reject → 前端报 [object Object]。
 * 请求注入 Authorization: Bearer；401 响应清态并跳登录。
 */
export const request: RequestConfig = {
  requestInterceptors: [
    (config: RequestOptions) => {
      const token = loadToken();
      if (token) {
        config.headers = { ...config.headers, Authorization: `Bearer ${token}` };
      }
      return config;
    },
  ],
  responseInterceptors: [
    [
      (response) => response,
      (error: any) => {
        if (error?.response?.status === 401) {
          clearSession();
          if (window.location.pathname !== '/login') {
            history.push('/login');
          }
        }
        return Promise.reject(error);
      },
    ],
  ],
};

// 全局初始化数据配置，用于 Layout 用户信息和权限初始化
// 更多信息见文档：https://umijs.org/docs/api/runtime-config#getinitialstate
export async function getInitialState(): Promise<{ currentUser: User | null }> {
  return { currentUser: loadCurrentUser() };
}

/**
 * 路由守卫：未登录（无用户或无 token）时跳转到 /login（登录页本身除外）。
 * 登录态由 Login 页 saveCurrentUser + saveToken 写入 localStorage，这里每次路由变化时校验。
 */
export function onRouteChange({ location }: { location: { pathname?: string } }) {
  const pathname = location.pathname ?? '';
  if (pathname !== '/login' && (!loadCurrentUser() || !loadToken())) {
    history.push('/login');
  }
}

export const layout: RunTimeLayoutConfig = () => {
  return {
    logo: 'https://img.alicdn.com/tfs/TB1YHEpwUT1gK0jSZFhXXaAtVXa-28-27.svg',
    menu: {
      locale: false,
    },
    avatarProps: {
      render: () => {
        const user = loadCurrentUser();
        return (
          <Dropdown
            menu={{
              items: [
                {
                  key: 'logout',
                  icon: <LogoutOutlined />,
                  label: '退出登录',
                  danger: true,
                },
              ],
              onClick: ({ key }) => {
                if (key === 'logout') {
                  clearSession();
                  history.push('/login');
                }
              },
            }}
          >
            <Space style={{ cursor: 'pointer', padding: '0 8px' }}>
              <Avatar size="small" icon={<UserOutlined />} />
              <span>{user?.name ?? '未登录'}</span>
            </Space>
          </Dropdown>
        );
      },
    },
  };
};
