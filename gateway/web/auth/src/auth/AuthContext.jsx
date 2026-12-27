import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { session, isAdmin, isPlatformAdmin } from './session.js';
import { DEV_IDENTITY, DEV_NO_AUTH, DEV_TOKEN } from './devBypass.js';
import { setUnauthorizedHandler } from '../api/client.js';
import * as api from '../api/auth.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => (DEV_NO_AUTH ? DEV_TOKEN : session.getToken()));
  const [identity, setIdentity] = useState(() => (DEV_NO_AUTH ? DEV_IDENTITY : session.getIdentity()));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // 预览模式下不校验登录态，也不因 401 清空本地状态。
    if (DEV_NO_AUTH) {
      setUnauthorizedHandler(null);
      return undefined;
    }
    setUnauthorizedHandler(() => {
      session.clear();
      setToken('');
      setIdentity(null);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  // 启动时用 /me 核对本地登录态，失效即清；其它错误保留本地态交由页面提示。
  const refresh = useCallback(async () => {
    if (DEV_NO_AUTH) {
      setReady(true);
      return;
    }
    const tk = session.getToken();
    if (!tk) {
      setReady(true);
      return;
    }
    try {
      const { data } = await api.me({ token: tk });
      session.save(tk, data);
      setIdentity(data);
    } catch (err) {
      if (err?.status === 401 || err?.code === 11001) {
        session.clear();
        setToken('');
        setIdentity(null);
      }
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const signIn = useCallback((tk, id) => {
    session.save(tk, id);
    setToken(tk);
    setIdentity(id);
  }, []);

  const signOut = useCallback(async () => {
    const tk = session.getToken();
    try {
      if (tk) await api.logout({ token: tk });
    } catch {
      // 服务端登出失败也要清本地态，避免残留无效令牌
    }
    session.clear();
    setToken('');
    setIdentity(null);
  }, []);

  const value = useMemo(
    () => ({
      token,
      identity,
      ready,
      isAdmin: isAdmin(identity),
      isPlatformAdmin: isPlatformAdmin(identity),
      signIn,
      signOut,
      refresh,
    }),
    [token, identity, ready, signIn, signOut, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
