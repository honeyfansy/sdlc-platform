import { Input } from 'antd';

const TAG_COOKIE = 'frontend_tag';
const TAG_COOKIE_MAX_AGE = 86400; // 1 天

/**
 * 多环境路由切换（tag 输入框）。
 * 提交后种 cookie frontend_tag（path=/，max-age=86400）并刷新页面；
 * URL 不变，后端依据 cookie 将请求路由到对应环境（如 prod / staging）。
 */
export default function TagSwitcher() {
  const handleSearch = (value: string) => {
    const tag = value.trim();
    if (!tag) return;
    document.cookie = `${TAG_COOKIE}=${tag}; path=/; max-age=${TAG_COOKIE_MAX_AGE}`;
    location.reload();
  };

  return (
    <Input.Search
      placeholder="环境 tag，如 prod / staging"
      allowClear
      enterButton="切换"
      onSearch={handleSearch}
      style={{ width: 260 }}
    />
  );
}
