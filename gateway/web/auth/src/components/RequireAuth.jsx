import { Spin, Typography } from 'antd';
import { Navigate, Outlet } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';

export default function RequireAuth() {
  const { token, ready, isAdmin } = useAuth();

  if (!ready) {
    return (
      <div className="center-screen">
        <Spin size="large" />
        <Typography.Text type="secondary">正在校验登录态…</Typography.Text>
      </div>
    );
  }
  if (!token) return <Navigate to="/login" replace />;
  if (!isAdmin) return <Navigate to="/forbidden" replace />;
  return <Outlet />;
}
