import { useState } from 'react';
import {
  KeyOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Avatar, Button, Dropdown, Layout, Menu } from 'antd';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { APP_NAME, APP_SUB, ICON_URL } from '../branding.js';

const { Header, Sider, Content } = Layout;

const SECTION_TITLES = {
  '/users': '用户管理',
  '/api-keys': 'API Key',
  '/profile': '个人中心',
};

export default function AdminLayout() {
  const { identity, signOut } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 1100);

  const items = [
    {
      type: 'group',
      label: '访问控制',
      children: [
        { key: '/users', icon: <TeamOutlined />, label: '用户管理' },
        { key: '/api-keys', icon: <KeyOutlined />, label: 'API Key' },
      ],
    },
    {
      type: 'group',
      label: '账号',
      children: [{ key: '/profile', icon: <UserOutlined />, label: '个人中心' }],
    },
  ];

  const selectedKey =
    Object.keys(SECTION_TITLES).find((key) => location.pathname.startsWith(key)) || '/users';

  const handleSignOut = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };

  return (
    <Layout className="app-shell">
      <Sider
        className={`app-sider${collapsed ? ' is-collapsed' : ''}`}
        width={236}
        collapsedWidth={72}
        collapsible
        collapsed={collapsed}
        trigger={null}
        breakpoint="lg"
        onBreakpoint={(broken) => setCollapsed(broken)}
      >
        <div className="brand">
          <img className="brand-mark" src={ICON_URL} alt="" />
          {!collapsed && (
            <span className="brand-text">
              <span className="brand-name">{APP_NAME}</span>
              <span className="brand-sub">{APP_SUB}</span>
            </span>
          )}
        </div>
        <nav className="app-nav">
          <Menu mode="inline" selectedKeys={[selectedKey]} items={items} onClick={({ key }) => navigate(key)} />
        </nav>
        {!collapsed && (
          <div className="context-card">
            <h4>当前身份</h4>
            <dl>
              <div className="context-row">
                <dt>用户</dt>
                <dd title={identity?.username || ''}>{identity?.username || '-'}</dd>
              </div>
              <div className="context-row">
                <dt>套餐</dt>
                <dd title={identity?.plan || ''}>{identity?.plan || 'free'}</dd>
              </div>
              <div className="context-row">
                <dt>角色</dt>
                <dd title={(identity?.roles || []).join(' / ')}>{(identity?.roles || []).join(' / ') || '-'}</dd>
              </div>
            </dl>
          </div>
        )}
      </Sider>
      <Layout>
        <Header className="app-topbar">
          <Button
            type="text"
            icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? '展开导航' : '收起导航'}
          />
          <span className="topbar-crumb">身份管理</span>
          <span className="topbar-sep" aria-hidden="true">
            /
          </span>
          <span className="topbar-title">{SECTION_TITLES[selectedKey]}</span>
          <span className="topbar-spacer" />
          <span className="topbar-env">内网 · 操作记审计</span>
          <Dropdown
            menu={{
              items: [
                { key: 'profile', icon: <UserOutlined />, label: '个人中心', onClick: () => navigate('/profile') },
                { type: 'divider' },
                { key: 'logout', icon: <LogoutOutlined />, danger: true, label: '退出登录', onClick: handleSignOut },
              ],
            }}
          >
            <button type="button" className="user-chip">
              <Avatar size={26} src={identity?.avatar_url || undefined} icon={<UserOutlined />} />
              <span className="user-chip-name">{identity?.nickname || identity?.username || '管理员'}</span>
            </button>
          </Dropdown>
        </Header>
        <Content>
          <Outlet />
        </Content>
      </Layout>
    </Layout>
  );
}
