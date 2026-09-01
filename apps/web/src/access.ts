// 权限定义：根据初始化数据定义项目中的权限，统一管理
// 参考文档 https://umijs.org/docs/max/access
import type { User } from '@/services/org';

export default (initialState?: { currentUser?: User | null }) => {
  const currentUser = initialState?.currentUser;
  return {
    isLoggedIn: !!currentUser,
    isGlobalAdmin: currentUser?.isGlobalAdmin === true,
  };
};
