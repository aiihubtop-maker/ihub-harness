import { useCallback, useEffect, useRef, useState } from 'react';
import {
  bindUnauthorized,
  clearSession,
  getStoredUser,
  getToken,
  login as apiLogin,
  logout as apiLogout,
  me,
  register as apiRegister,
  sendEmailCode,
} from '@/lib/api/auth';
import { setOfflineMode } from '@/lib/api/client';
import { readItem, removeItem, writeItem } from '@/lib/storage';
import type { AuthForm, AuthUser, LoginMethod } from '@/lib/types';

export type AuthMode = 'login' | 'register';

const OFFLINE_MODE_KEY = 'ihub_offline_mode';
const EMPTY_FORM: AuthForm = { username: '', email: '', password: '', emailCode: '' };
const OFFLINE_USER: AuthUser = { username: '离线模式', nickname: '离线用户', roles: [] };

export function readStoredOfflineMode(): boolean {
  return readItem(OFFLINE_MODE_KEY) === '1';
}

/**
 * 认证状态与流程。
 *
 * 登录态失效（401/11001）时统一清本地会话回到登录页，
 * 但保留待补报的前端事件结果，重新登录后核对补报。
 */
export function useAuth() {
  const [token, setToken] = useState<string>(() => getToken());
  const [offlineMode, setOfflineModeState] = useState<boolean>(() => {
    const initial = readStoredOfflineMode();
    if (initial) setOfflineMode(true);
    return initial;
  });
  const [user, setUser] = useState<AuthUser | null>(() => (readStoredOfflineMode() ? OFFLINE_USER : getStoredUser()));
  const [authChecked, setAuthChecked] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>('login');
  const [loginMethod, setLoginMethod] = useState<LoginMethod>('password');
  const [form, setForm] = useState<AuthForm>(EMPTY_FORM);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [codeBusy, setCodeBusy] = useState(false);

  /** 身份失效回调由 App 注入：负责中止所有流式连接。 */
  const onUnauthorizedRef = useRef<() => void>(() => {});
  const setOnUnauthorized = useCallback((fn: () => void) => {
    onUnauthorizedRef.current = fn;
  }, []);

  const patchForm = useCallback((patch: Partial<AuthForm>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  }, []);

  const switchMode = useCallback((mode: AuthMode) => {
    setAuthMode(mode);
    setError('');
    setNotice('');
  }, []);

  const switchLoginMethod = useCallback((method: LoginMethod) => {
    setLoginMethod(method);
    setError('');
    setNotice('');
  }, []);

  const requestEmailCode = useCallback(async () => {
    setError('');
    setNotice('');
    if (!form.email.trim()) {
      setError('请先填写邮箱再获取验证码');
      return;
    }
    setCodeBusy(true);
    try {
      await sendEmailCode({
        purpose: authMode === 'login' ? 'login' : 'register',
        email: form.email.trim(),
      });
      setNotice('验证码已发送到邮箱，请查收');
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送验证码失败');
    } finally {
      setCodeBusy(false);
    }
  }, [authMode, form.email]);

  /** 提交登录/注册表单；成功后回写 token 与用户信息。 */
  const submit = useCallback(async () => {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const payload = {
        username: form.username.trim(),
        email: form.email.trim(),
        password: form.password,
        emailCode: form.emailCode.trim(),
        loginType: loginMethod,
      };
      if (authMode === 'login') {
        removeItem(OFFLINE_MODE_KEY);
        setOfflineMode(false);
        await apiLogin(payload);
      } else {
        removeItem(OFFLINE_MODE_KEY);
        setOfflineMode(false);
        const res = await apiRegister(payload);
        if (res?.status === 'pending') {
          setNotice(`注册申请已提交（单号 ${res.application_id}），请等待管理员审批后登录`);
          return;
        }
        setAuthMode('login');
        setNotice('注册成功，请登录');
        return;
      }
      const tok = getToken();
      setOfflineModeState(false);
      setToken(tok);
      const stored = getStoredUser();
      if (tok) {
        try {
          const u = await me();
          setUser(u);
        } catch {
          setUser(stored || { username: payload.username });
        }
      }
      setAuthChecked(true);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : '认证失败');
      return false;
    } finally {
      setBusy(false);
    }
  }, [authMode, form, loginMethod]);

  const enterOffline = useCallback(() => {
    setError('');
    setNotice('');
    clearSession();
    writeItem(OFFLINE_MODE_KEY, '1');
    setOfflineMode(true);
    setOfflineModeState(true);
    setToken('');
    setUser(OFFLINE_USER);
    setAuthChecked(true);
  }, []);

  const logout = useCallback(async () => {
    if (offlineMode) {
      removeItem(OFFLINE_MODE_KEY);
      setOfflineMode(false);
      setOfflineModeState(false);
      setToken('');
      setUser(null);
      return;
    }
    await apiLogout();
    setToken('');
    setUser(null);
  }, [offlineMode]);

  /** 恢复登录态：已进入离线模式时不做校验；在线模式本地有 token 时向 Auth 校验一次。 */
  const restore = useCallback(async () => {
    if (readStoredOfflineMode()) {
      setOfflineMode(true);
      setOfflineModeState(true);
      setUser(OFFLINE_USER);
      setAuthChecked(true);
      return;
    }
    setOfflineMode(false);
    const tok = getToken();
    if (!tok) {
      setAuthChecked(true);
      return;
    }
    try {
      const u = await me();
      setUser(u);
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code !== 11001) setError(err instanceof Error ? err.message : '恢复登录失败');
    } finally {
      setAuthChecked(true);
    }
  }, []);

  // 绑定全局身份失效处理：清登录态并通知上层中止流式连接。
  useEffect(() => {
    bindUnauthorized(() => {
      onUnauthorizedRef.current();
      clearSession();
      setToken('');
      setUser(null);
      setError('登录已失效，请重新登录');
    });
  }, []);

  return {
    token,
    user,
    offlineMode,
    authChecked,
    authMode,
    loginMethod,
    form,
    error,
    notice,
    busy,
    codeBusy,
    patchForm,
    switchMode,
    switchLoginMethod,
    requestEmailCode,
    submit,
    enterOffline,
    logout,
    restore,
    setOnUnauthorized,
  };
}

export type UseAuthResult = ReturnType<typeof useAuth>;
