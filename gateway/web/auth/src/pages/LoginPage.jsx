import { useEffect, useState } from 'react';
import { LockOutlined, MailOutlined, UserOutlined } from '@ant-design/icons';
import { App, Button, Form, Input, Segmented, Space } from 'antd';
import { Navigate, useNavigate } from 'react-router-dom';
import { login, sendEmailCode } from '../api/auth.js';
import { useAuth } from '../auth/AuthContext.jsx';
import ErrorAlert from '../components/ErrorAlert.jsx';
import { APP_NAME, APP_SUB, ICON_URL } from '../branding.js';

const MODULES = [
  { key: 'users', label: '用户、角色与启停' },
  { key: 'api_keys', label: 'API Key 签发与吊销' },
];

export default function LoginPage() {
  const { token, isAdmin, signIn } = useAuth();
  const navigate = useNavigate();
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [mode, setMode] = useState('password');
  const [error, setError] = useState(null);
  const [sending, setSending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [countdown, setCountdown] = useState(0);

  useEffect(() => {
    if (countdown <= 0) return undefined;
    const timer = setTimeout(() => setCountdown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  if (token && isAdmin) return <Navigate to="/users" replace />;

  function handleModeChange(next) {
    setMode(next);
    setError(null);
  }

  async function handleSendCode() {
    setError(null);
    let values;
    try {
      values = await form.validateFields(['email']);
    } catch {
      return;
    }
    setSending(true);
    try {
      await sendEmailCode({
        purpose: 'login',
        email: (values.email || '').trim(),
      });
      setCountdown(60);
      message.success('验证码已发送至邮箱，10 分钟内有效');
    } catch (err) {
      setError(err);
    } finally {
      setSending(false);
    }
  }

  async function handleSubmit(values) {
    setError(null);
    setSubmitting(true);
    try {
      const payload =
        mode === 'password'
          ? {
              username: (values.username || '').trim(),
              password: values.password || '',
            }
          : {
              email: (values.email || '').trim(),
              emailCode: (values.email_code || '').trim(),
            };
      const { data } = await login(payload);
      signIn(data.token, data);
      message.success('登录成功');
      navigate('/users', { replace: true });
    } catch (err) {
      if (err?.code === 11001) {
        setError({
          message: mode === 'password' ? '账号或密码不正确' : '邮箱或验证码不正确',
          requestId: err.requestId,
        });
      } else {
        setError(err);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="login-brand">
          <img src={ICON_URL} alt="ihub" />
          <span className="login-brand-text">
            <span className="login-brand-name">{APP_NAME}</span>
            <span className="login-brand-sub">{APP_SUB}</span>
          </span>
        </div>

        <h1 className="login-title">管理员登录</h1>
        <p className="login-subtitle">选择账号密码或邮箱验证码二选一登录</p>

        <ErrorAlert error={error} onClose={() => setError(null)} />

        <Segmented
          block
          style={{ marginBottom: 16 }}
          value={mode}
          onChange={handleModeChange}
          options={[
            { label: '账号密码登录', value: 'password' },
            { label: '邮箱验证码登录', value: 'email_code' },
          ]}
        />

        <Form form={form} layout="vertical" requiredMark={false} onFinish={handleSubmit}>
          {mode === 'password' ? (
            <>
              <Form.Item
                label="用户名"
                name="username"
                rules={[
                  { required: true, message: '请输入用户名' },
                  { max: 64, message: '用户名不超过 64 个字符' },
                ]}
              >
                <Input prefix={<UserOutlined />} autoComplete="username" placeholder="用户名" />
              </Form.Item>
              <Form.Item label="密码" name="password" rules={[{ required: true, message: '请输入密码' }]}>
                <Input.Password prefix={<LockOutlined />} autoComplete="current-password" placeholder="密码" />
              </Form.Item>
            </>
          ) : (
            <>
              <Form.Item
                label="邮箱"
                name="email"
                rules={[
                  { required: true, message: '请输入邮箱' },
                  { type: 'email', message: '请输入有效的邮箱地址' },
                ]}
              >
                <Input prefix={<MailOutlined />} autoComplete="email" placeholder="绑定邮箱" />
              </Form.Item>
              <Form.Item label="邮箱验证码" required>
                <Space.Compact style={{ width: '100%' }}>
                  <Form.Item
                    name="email_code"
                    noStyle
                    rules={[{ required: true, message: '请输入邮箱验证码' }]}
                  >
                    <Input prefix={<MailOutlined />} placeholder="邮箱收到的验证码" maxLength={8} />
                  </Form.Item>
                  <Button style={{ width: 132 }} onClick={handleSendCode} loading={sending} disabled={countdown > 0}>
                    {countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}
                  </Button>
                </Space.Compact>
              </Form.Item>
            </>
          )}
          <Button type="primary" htmlType="submit" size="large" block loading={submitting}>
            登录
          </Button>
        </Form>

        <ul className="login-chips">
          {MODULES.map((item) => (
            <li key={item.key}>{item.label}</li>
          ))}
        </ul>

        <p className="login-footnote">
          内网管理入口 · 请勿在公网暴露。仅具备 admin 角色的账号可进入管理后台。
        </p>
      </div>
    </div>
  );
}
