import { Button, Result } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';

export default function ForbiddenPage() {
  const { identity, signOut } = useAuth();
  const navigate = useNavigate();

  const handleSwitch = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };

  return (
    <div className="center-screen">
      <Result
        status="403"
        title="无管理权限"
        subTitle={`当前账号 ${identity?.username || ''} 缺少 admin 角色，无法进入管理后台。`}
        extra={
          <Button type="primary" onClick={handleSwitch}>
            退出并更换账号
          </Button>
        }
      />
    </div>
  );
}
