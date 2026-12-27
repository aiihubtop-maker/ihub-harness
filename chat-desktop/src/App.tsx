import { Suspense, lazy, useEffect } from 'react';
import { useAuth, type UseAuthResult } from '@/hooks/useAuth';
import AuthPanel from '@/components/app/AuthPanel';
import DesktopGuestShell from '@/desktop/DesktopGuestShell';

/**
 * 应用根组件：只负责身份与「登录后工作区」的装配。
 *
 * 首屏（登录页）不需要聊天工作区的任何代码：
 * 流式客户端、消息列表、审批卡片等全部位于懒加载块，
 * 登录成功后才下载，不占用首屏带宽。
 */
export default function App() {
  const auth = useAuth();
  const { token, authChecked } = auth;

  // 恢复登录态
  useEffect(() => {
    void auth.restore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!authChecked) {
    return (
      <DesktopGuestShell>
        <div className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">
          正在恢复会话…
        </div>
      </DesktopGuestShell>
    );
  }

  if (!token && !auth.offlineMode) {
    return (
      <DesktopGuestShell>
        <AuthPanel
          mode={auth.authMode}
          loginMethod={auth.loginMethod}
          form={auth.form}
          error={auth.error}
          notice={auth.notice}
          busy={auth.busy}
          codeBusy={auth.codeBusy}
          onPatch={auth.patchForm}
          onSwitchMode={auth.switchMode}
          onSwitchLoginMethod={auth.switchLoginMethod}
          onRequestCode={() => void auth.requestEmailCode()}
          onSubmit={() => void auth.submit()}
          onEnterOffline={() => auth.enterOffline()}
        />
      </DesktopGuestShell>
    );
  }

  return (
    <Suspense fallback={<WorkspaceSkeleton />}>
      <ChatWorkspace auth={auth} token={token} offline={auth.offlineMode} />
    </Suspense>
  );
}

/**
 * 聊天工作区（懒加载）。
 *
 * 独立成块后，只有登录成功的用户才会下载这部分的 JS。
 */
const ChatWorkspace = lazy(() => import('@/components/app/ChatWorkspace'));

function WorkspaceSkeleton() {
  return (
    <DesktopGuestShell>
      <div className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">
        正在加载工作区…
      </div>
    </DesktopGuestShell>
  );
}

export interface ChatWorkspaceProps {
  auth: UseAuthResult;
  token: string;
}
