// 运行时配置

import { history, type RunTimeLayoutConfig } from '@umijs/max';
import { App as AntdApp, Avatar, Dropdown, Space } from 'antd';
import { LogoutOutlined, UserOutlined } from '@ant-design/icons';
import { clearCurrentUser, loadCurrentUser } from '@/utils/auth';

/**
 * 用 antd <App> 包裹整棵应用树，使 message/modal/notification 走 context
 * （antd v5 静态方法无 context，会告警且吃不到 ConfigProvider 主题）。
 */
export function rootContainer(container: React.ReactNode) {
  return <AntdApp>{container}</AntdApp>;
}

// 全局初始化数据配置，用于 Layout 用户信息和权限初始化
// 更多信息见文档：https://umijs.org/docs/api/runtime-config#getinitialstate
export async function getInitialState(): Promise<{ name: string }> {
  return { name: 'ai-dlc-l2' };
}

/**
 * 路由守卫：未登录时跳转到 /login（登录页本身除外）。
 * 登录态由 Login 页 saveCurrentUser 写入 localStorage，这里每次路由变化时校验。
 */
export function onRouteChange({ location }: { location: { pathname?: string } }) {
  const pathname = location.pathname ?? '';
  if (pathname !== '/login' && !loadCurrentUser()) {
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
                  clearCurrentUser();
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
