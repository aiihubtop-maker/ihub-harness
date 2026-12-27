import { useState } from 'react';
import type { AuthForm, LoginMethod } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { cn } from '@/lib/utils';

export interface AuthPanelProps {
  mode: 'login' | 'register';
  loginMethod: LoginMethod;
  form: AuthForm;
  error: string;
  notice: string;
  busy: boolean;
  codeBusy: boolean;
  onPatch: (patch: Partial<AuthForm>) => void;
  onSwitchMode: (mode: 'login' | 'register') => void;
  onSwitchLoginMethod: (method: LoginMethod) => void;
  onRequestCode: () => void;
  onSubmit: () => void;
  onEnterOffline?: () => void;
}

/** 登录/注册面板：账号密码、邮箱验证码或离线模式进入。 */
export function AuthPanel({
  mode, loginMethod, form, error, notice, busy, codeBusy,
  onPatch, onSwitchMode, onSwitchLoginMethod, onRequestCode, onSubmit, onEnterOffline,
}: AuthPanelProps) {
  const [showPassword, setShowPassword] = useState(false);
  const showUsername = mode === 'register' || loginMethod === 'password';
  const showEmail = mode === 'register' || loginMethod === 'email_code';
  const showPasswordField = mode === 'register' || loginMethod === 'password';
  const showCode = mode === 'register' || loginMethod === 'email_code';

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-6">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-card p-6 shadow-sm"
      >
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-xl font-semibold">ihub 智能助手</h1>
            <Badge variant="secondary" size="sm">离线可用</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {mode === 'login' ? '登录你的账号，或以离线模式进入' : '注册新账号'}
          </p>
        </div>

        {mode === 'login' && (
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              variant={loginMethod === 'password' ? 'primary' : 'outline'}
              size="sm"
              onClick={() => onSwitchLoginMethod('password')}
            >
              账号密码
            </Button>
            <Button
              type="button"
              variant={loginMethod === 'email_code' ? 'primary' : 'outline'}
              size="sm"
              onClick={() => onSwitchLoginMethod('email_code')}
            >
              邮箱验证码
            </Button>
          </div>
        )}

        {showUsername && (
          <label className="block space-y-1.5">
            <span className="text-xs text-muted-foreground">账号</span>
            <Input
              required
              value={form.username}
              onChange={(e) => onPatch({ username: e.target.value })}
              placeholder="请输入账号（如 lixindong）"
              autoComplete="username"
            />
          </label>
        )}

        {showEmail && (
          <label className="block space-y-1.5">
            <span className="text-xs text-muted-foreground">邮箱</span>
            <Input
              type="email"
              required
              value={form.email}
              onChange={(e) => onPatch({ email: e.target.value })}
              placeholder="you@example.com"
              autoComplete="email"
            />
          </label>
        )}

        {showPasswordField && (
          <label className="block space-y-1.5">
            <span className="text-xs text-muted-foreground">密码</span>
            <div className="relative">
              <Input
                type={showPassword ? 'text' : 'password'}
                required
                minLength={8}
                value={form.password}
                onChange={(e) => onPatch({ password: e.target.value })}
                placeholder="至少 8 位"
                autoComplete="current-password"
                className="pr-16"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-muted-foreground hover:text-foreground"
              >
                {showPassword ? '隐藏' : '显示'}
              </button>
            </div>
          </label>
        )}

        {showCode && (
          <label className="block space-y-1.5">
            <span className="text-xs text-muted-foreground">邮箱验证码</span>
            <div className="flex gap-2">
              <Input
                required
                value={form.emailCode}
                onChange={(e) => onPatch({ emailCode: e.target.value })}
                placeholder="6 位验证码"
                inputMode="numeric"
                className="min-w-0 flex-1"
              />
              <Button
                type="button"
                variant="outline"
                disabled={codeBusy}
                onClick={onRequestCode}
                className="shrink-0 whitespace-nowrap"
              >
                {codeBusy ? '发送中…' : '获取验证码'}
              </Button>
            </div>
          </label>
        )}

        {notice && (
          <Alert className="py-2 text-xs">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive" className="py-2 text-xs">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <Button type="submit" variant="primary" className="w-full" disabled={busy}>
          {busy ? '请稍候…' : mode === 'login' ? '登录' : '提交注册'}
        </Button>

        {onEnterOffline && (
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={busy}
            onClick={onEnterOffline}
          >
            离线模式进入
          </Button>
        )}

        <button
          type="button"
          onClick={() => onSwitchMode(mode === 'login' ? 'register' : 'login')}
          className={cn('w-full text-center text-xs text-primary hover:underline')}
        >
          {mode === 'login' ? '没有账号？去注册' : '已有账号？去登录'}
        </button>

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          离线模式全程不连接后端，仅使用本机功能。登录态失效会保留未回传的前端事件结果，重新登录后核对补报。
        </p>
      </form>
    </div>
  );
}

export default AuthPanel;
