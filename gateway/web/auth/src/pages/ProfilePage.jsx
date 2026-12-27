import { useEffect, useState } from 'react';
import { LogoutOutlined } from '@ant-design/icons';
import { App, Button, Form, Input, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';
import { updateMe } from '../api/auth.js';
import { useAuth } from '../auth/AuthContext.jsx';
import ErrorAlert from '../components/ErrorAlert.jsx';
import PageShell, { Panel } from '../components/PageShell.jsx';
import { MonoText, RoleTag } from '../components/StatusTag.jsx';

export default function ProfilePage() {
  const { token, identity, signOut, refresh } = useAuth();
  const navigate = useNavigate();
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    form.setFieldsValue({ nickname: identity?.nickname || '', avatar_url: identity?.avatar_url || '' });
  }, [identity, form]);

  async function handleSave(values) {
    setError(null);
    setSaving(true);
    try {
      await updateMe({
        token,
        nickname: values.nickname,
        avatarUrl: values.avatar_url,
      });
      message.success('已保存');
      await refresh();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  }

  const handleSignOut = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };

  const roles = identity?.roles || [];

  return (
    <PageShell title="个人中心" description="当前登录身份与个人资料。">
      <Panel
        title="当前身份"
        actions={
          <Button icon={<LogoutOutlined />} danger onClick={handleSignOut}>
            退出登录
          </Button>
        }
      >
        <dl className="kv-grid">
          <div className="kv-item">
            <dt>用户 ID</dt>
            <dd>
              <MonoText>{identity?.user_id || '-'}</MonoText>
            </dd>
          </div>
          <div className="kv-item">
            <dt>用户名</dt>
            <dd>{identity?.username || '-'}</dd>
          </div>
          <div className="kv-item">
            <dt>邮箱</dt>
            <dd>{identity?.email || '-'}</dd>
          </div>
          <div className="kv-item">
            <dt>套餐</dt>
            <dd>{identity?.plan || 'free'}</dd>
          </div>
          <div className="kv-item">
            <dt>角色</dt>
            <dd>{roles.length ? roles.map((role) => <RoleTag key={role} value={role} />) : '-'}</dd>
          </div>
        </dl>
      </Panel>

      <Panel title="个人资料">
        <div className="panel-body">
          <ErrorAlert error={error} />
          <Form form={form} layout="vertical" onFinish={handleSave} style={{ maxWidth: 480 }}>
            <Form.Item
              label="昵称"
              name="nickname"
              rules={[{ max: 64, message: '昵称不超过 64 个字符' }]}
              extra="留空则使用系统默认昵称"
            >
              <Input placeholder="昵称" />
            </Form.Item>
            <Form.Item label="头像地址" name="avatar_url" rules={[{ max: 2048, message: '地址过长' }]}>
              <Input placeholder="https://example.com/avatar.png" />
            </Form.Item>
            <Typography.Paragraph type="secondary">邮箱不支持在此修改，如需变更请联系管理员。</Typography.Paragraph>
            <Button type="primary" htmlType="submit" loading={saving}>
              保存
            </Button>
          </Form>
        </div>
      </Panel>
    </PageShell>
  );
}
