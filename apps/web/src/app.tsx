// 运行时配置

import type { RunTimeLayoutConfig } from '@umijs/max';
import TagSwitcher from '@/components/TagSwitcher';

// 全局初始化数据配置，用于 Layout 用户信息和权限初始化
// 更多信息见文档：https://umijs.org/docs/api/runtime-config#getinitialstate
export async function getInitialState(): Promise<{ name: string }> {
  return { name: 'ai-dlc-l2' };
}

export const layout: RunTimeLayoutConfig = () => {
  return {
    logo: 'https://img.alicdn.com/tfs/TB1YHEpwUT1gK0jSZFhXXaAtVXa-28-27.svg',
    menu: {
      locale: false,
    },
    // 多环境路由：header 右侧 tag 切换入口
    rightContentRender: () => <TagSwitcher />,
  };
};
