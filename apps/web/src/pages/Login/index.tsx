import { useEffect, useState } from 'react';
import { Button, Card, Divider, Form, Input, Space, Typography, App } from 'antd';
import { QrcodeOutlined } from '@ant-design/icons';
import { history } from '@umijs/max';
import { login, register } from '@/services/org';
import { clearSession, saveCurrentUser, saveToken } from '@/utils/auth';

interface FormValues {
  username: string;
  password: string;
  name?: string;
}

/**
 * 登录页：自用户体系（用户名+密码登录/注册），钉钉登录在钉钉应用配置就绪后接入。
 */
export default function Login() {
  const { message } = App.useApp();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [loading, setLoading] = useState(false);
  const [form] = Form.useForm<FormValues>();

  // 钉钉 OAuth 回调：后端 GET /api/v1/auth/dingtalk/callback 目前只 redirect 带
  // ?userId&name、不签发会话 token，无法建立真会话（Task 5 守卫要求「有 user 且 有 token」）。
  // 因此不进入半登录态：清掉可能残留的 user/token，提示改用账号密码登录，留在 /login。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const userId = params.get('userId');
    if (!userId) return;
    clearSession();
    message.warning('钉钉登录尚未接入会话令牌，请先用账号密码登录');
  }, [message]);

  const handleSubmit = async () => {
    const values = await form.validateFields();
    setLoading(true);
    try {
      const { user, token } =
        mode === 'login'
          ? await login({ username: values.username, password: values.password })
          : await register({
              username: values.username,
              password: values.password,
              name: values.name,
            });
      saveCurrentUser(user);
      saveToken(token);
      message.success(`欢迎，${user.name}`);
      history.push('/requirements');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 100 }}>
      <Card title={mode === 'login' ? '登录 ai-dlc-l2' : '注册账号'} style={{ width: 380 }}>
        <Form form={form} layout="vertical" onFinish={() => void handleSubmit()}>
          <Form.Item
            name="username"
            label="用户名"
            rules={[{ required: true, message: '请输入用户名' }]}
          >
            <Input placeholder="用户名" autoComplete="username" />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            rules={[
              { required: true, message: '请输入密码' },
              { min: 6, message: '密码至少 6 位' },
            ]}
          >
            <Input.Password placeholder="密码" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
          </Form.Item>
          {mode === 'register' && (
            <Form.Item name="name" label="姓名">
              <Input placeholder="姓名（默认同用户名）" />
            </Form.Item>
          )}
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Button type="primary" block loading={loading} htmlType="submit">
              {mode === 'login' ? '登录' : '注册'}
            </Button>
            <Typography.Link onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); form.resetFields(); }}>
              {mode === 'login' ? '没有账号？去注册' : '已有账号？去登录'}
            </Typography.Link>
          </Space>
          {mode === 'login' && (
            <>
              <Divider plain>或</Divider>
              <Button
                block
                icon={<QrcodeOutlined />}
                onClick={() => {
                  window.location.href = '/api/v1/auth/dingtalk/authorize';
                }}
              >
                钉钉扫码登录
              </Button>
            </>
          )}
        </Form>
      </Card>
    </div>
  );
}
