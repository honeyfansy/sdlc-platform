import { useState } from 'react';
import { Button, Card, Input, Space, Typography, App } from 'antd';
import { history } from '@umijs/max';
import { login } from '@/services/org';
import { saveCurrentUser } from '@/utils/auth';

/**
 * 登录页（MVP 本地登录兜底：按姓名登录/注册）。
 * 钉钉扫码登录在钉钉应用配置就绪后接入，此处先给本地入口。
 */
export default function Login() {
  const { message } = App.useApp();
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);

  const handleLogin = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      message.warning('请输入姓名');
      return;
    }
    setLoading(true);
    try {
      const user = await login(trimmed);
      saveCurrentUser(user);
      message.success(`欢迎，${user.name}`);
      history.push('/requirements');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 120 }}>
      <Card title="登录 ai-dlc-l2" style={{ width: 360 }}>
        <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
          <Typography.Text type="secondary">
            输入姓名登录（钉钉登录接入前先用本地账号）
          </Typography.Text>
          <Input
            placeholder="姓名，如 张维新"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onPressEnter={() => void handleLogin()}
            allowClear
          />
          <Button type="primary" block loading={loading} onClick={() => void handleLogin()}>
            登录
          </Button>
        </Space>
      </Card>
    </div>
  );
}
