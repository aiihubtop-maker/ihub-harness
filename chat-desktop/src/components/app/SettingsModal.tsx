import { useEffect, useState } from 'react';
import {
  Bug, Check, CornerDownLeft, Cpu, Info, Loader2, Monitor, Moon, Palette,
  Plug, Sparkles, Sun, UserRound, X, Zap,
} from 'lucide-react';
import { updateNickname } from '@/lib/api/auth';
import type { SendMode, SendShortcut, ThemePreference, UserPreferences } from '@/lib/preferences';
import type { AuthUser } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { CustomSkillsSection } from '@/components/app/CustomSkillsSection';
import { SkillMarketSourcesSection } from '@/components/app/SkillMarketSourcesSection';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { DesktopSettings } from './DesktopTools';
import { DesktopUpdateSettings } from '@/desktop/DesktopUpdateSettings';
import { McpConfigPanel } from './McpConfigPanel';
import { RemoteMcpPanel } from './RemoteMcpPanel';
import { ModelConfigPanel } from '@/components/app/ModelConfigPanel';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

type SettingsTab = 'profile' | 'appearance' | 'models' | 'local' | 'mcp' | 'skills' | 'about';

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  user: AuthUser | null;
  prefs: UserPreferences;
  onChangePrefs: (next: UserPreferences) => void;
  onUserUpdated: (user: AuthUser) => void;
  offline?: boolean;
}

export function SettingsModal({
  open, onClose, user, prefs, onChangePrefs, onUserUpdated, offline = false,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>('profile');
  const [mcpTab, setMcpTab] = useState<'local' | 'remote'>('local');
  const [nickname, setNickname] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setNickname(String(user?.nickname || user?.name || user?.username || ''));
    setNotice(null);
  }, [open, user]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const featureList = Array.isArray(user?.features) ? user.features : [];
  const hasDesktopFeature = featureList.includes('master_agent.desktop_tools');
  const desktopAuthorized = offline || hasDesktopFeature;
  const desktopUnauthorizedReason = offline
    ? undefined
    : !user
      ? '登录后可管理本机工具权限，当前本机工具不会发送给模型。'
      : !hasDesktopFeature
        ? '当前账号未开通本机工具权限（master_agent.desktop_tools），本机工具不会发送给模型。'
        : undefined;

  const handleSaveNickname = async () => {
    if (offline) {
      setNotice({ type: 'err', text: '离线模式下不会连接后端修改昵称' });
      return;
    }
    const val = nickname.trim();
    if (!val) {
      setNotice({ type: 'err', text: '昵称不能为空' });
      return;
    }
    setSavingProfile(true);
    setNotice(null);
    try {
      const updated = await updateNickname(val);
      onUserUpdated({ ...user, ...updated, nickname: val });
      setNotice({ type: 'ok', text: '昵称已保存' });
    } catch (err) {
      setNotice({ type: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSavingProfile(false);
    }
  };

  const navItems: { id: SettingsTab; label: string; icon: typeof UserRound }[] = [
    { id: 'profile', label: '个人资料', icon: UserRound },
    { id: 'appearance', label: '外观与发送', icon: Palette },
    { id: 'local', label: '本地工具', icon: Cpu },
    { id: 'mcp', label: 'MCP 服务', icon: Plug },
    { id: 'skills', label: '技能列表', icon: Sparkles },
    { id: 'models', label: '模型配置', icon: Cpu },
    { id: 'about', label: '关于与更新', icon: Info },
  ];

  const themeOptions: { value: ThemePreference; label: string; icon: typeof Monitor }[] = [
    { value: 'system', label: '跟随系统', icon: Monitor },
    { value: 'light', label: '亮色', icon: Sun },
    { value: 'dark', label: '暗色', icon: Moon },
  ];

  const shortcutOptions: { value: SendShortcut; label: string; desc: string }[] = [
    { value: 'enter', label: 'Enter', desc: '按 Enter 发送，Shift+Enter 换行' },
    { value: 'ctrl_enter', label: 'Ctrl + Enter', desc: '按 Ctrl+Enter 发送，Enter 换行' },
  ];

  const sendModeOptions: { value: SendMode; label: string; desc: string }[] = [
    { value: 'queue', label: '排队发送', desc: '回复生成中时，新消息进入队列依次发送' },
    { value: 'immediate', label: '立即发送', desc: '回复生成中时，立即打断并发送新消息' },
  ];

  // 遮罩不响应点击：设置面板只允许点关闭按钮或按 Esc 关闭，避免误触遮罩丢失未保存的输入
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]">
      <div className="flex h-[min(640px,88vh)] w-full max-w-[820px] overflow-hidden rounded-2xl border border-border bg-background shadow-2xl">
        {/* 左侧菜单 */}
        <aside className="flex w-44 shrink-0 flex-col border-r border-border bg-muted/30 p-3">
          <div className="mb-3 px-2.5 text-sm font-semibold text-foreground">设置</div>
          <nav className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => { setTab(item.id); setNotice(null); }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors',
                    active
                      ? 'bg-background text-foreground shadow-sm ring-1 ring-border/70'
                      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* 右侧内容 */}
        <section className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h2 className="text-sm font-semibold text-foreground">
              {navItems.find((n) => n.id === tab)?.label}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭设置"
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </header>

          <div className="ihub-scroll-thin flex-1 overflow-y-auto p-5">
            {notice && (
              <div
                className={cn(
                  'mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs',
                  notice.type === 'ok'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-destructive/30 bg-destructive/10 text-destructive',
                )}
              >
                {notice.type === 'ok' ? <Check className="size-3.5 shrink-0" /> : null}
                <span>{notice.text}</span>
              </div>
            )}

            {tab === 'profile' && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <label className="text-xs font-medium text-foreground">昵称</label>
                  <div className="flex gap-2">
                    <Input
                      value={nickname}
                      onChange={(e) => setNickname(e.target.value)}
                      placeholder="输入你的显示昵称"
                      maxLength={32}
                    />
                    <Button variant="primary" onClick={() => void handleSaveNickname()} disabled={savingProfile}>
                      {savingProfile ? <Loader2 className="animate-spin" /> : null}
                      保存
                    </Button>
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-muted/25 divide-y divide-border/70">
                  {[
                    ['用户名', String(user?.username || '-')],
                    ['邮箱', String(user?.email || '-')],
                    ['角色', Array.isArray(user?.roles) && user.roles.length > 0 ? user.roles.join(', ') : 'user'],
                    ['用户 ID', String(user?.user_id || '-')],
                  ].map(([k, v]) => (
                    <div key={k} className="flex items-center justify-between gap-4 px-4 py-2.5 text-xs">
                      <span className="shrink-0 text-muted-foreground">{k}</span>
                      <Tip label={v}>
                        <span className="truncate font-mono text-foreground">{v}</span>
                      </Tip>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {tab === 'appearance' && (
              <div className="space-y-6">
                <div className="space-y-2.5">
                  <div className="text-xs font-medium text-foreground">界面主题</div>
                  <div className="grid grid-cols-3 gap-2.5">
                    {themeOptions.map((opt) => {
                      const Icon = opt.icon;
                      const active = prefs.theme === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onChangePrefs({ ...prefs, theme: opt.value })}
                          className={cn(
                            'flex flex-col items-center gap-1.5 rounded-xl border p-3 text-xs font-medium transition-all',
                            active
                              ? 'border-primary bg-primary/10 text-primary'
                              : 'border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground',
                          )}
                        >
                          <Icon className="size-4" />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <CornerDownLeft className="size-3.5 text-muted-foreground" />
                    发送按钮快捷键
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    {shortcutOptions.map((opt) => {
                      const active = prefs.sendShortcut === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onChangePrefs({ ...prefs, sendShortcut: opt.value })}
                          className={cn(
                            'rounded-xl border p-3 text-left transition-all',
                            active
                              ? 'border-primary bg-primary/10'
                              : 'border-border bg-background hover:border-foreground/30',
                          )}
                        >
                          <div className={cn('text-xs font-semibold', active ? 'text-primary' : 'text-foreground')}>
                            {opt.label}
                          </div>
                          <div className="mt-1 text-[11px] text-muted-foreground">{opt.desc}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Zap className="size-3.5 text-muted-foreground" />
                    生成中发送方式
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    {sendModeOptions.map((opt) => {
                      const active = prefs.sendMode === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onChangePrefs({ ...prefs, sendMode: opt.value })}
                          className={cn(
                            'rounded-xl border p-3 text-left transition-all',
                            active
                              ? 'border-primary bg-primary/10'
                              : 'border-border bg-background hover:border-foreground/30',
                          )}
                        >
                          <div className={cn('text-xs font-semibold', active ? 'text-primary' : 'text-foreground')}>
                            {opt.label}
                          </div>
                          <div className="mt-1 text-[11px] text-muted-foreground">{opt.desc}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Bug className="size-3.5 text-muted-foreground" />
                    调试信息
                  </div>
                  <div
                    onClick={() => onChangePrefs({ ...prefs, showDebugInfo: !prefs.showDebugInfo })}
                    className={cn(
                      'flex w-full cursor-pointer items-center justify-between gap-4 rounded-xl border p-3 text-left transition-all',
                      prefs.showDebugInfo
                        ? 'border-primary bg-primary/10'
                        : 'border-border bg-background hover:border-foreground/30',
                    )}
                  >
                    <span className="text-xs text-muted-foreground">
                      在回复下方显示变更记录等内部元信息
                    </span>
                    <Switch
                      checked={prefs.showDebugInfo}
                      aria-label="在回复下方显示变更记录等内部元信息"
                      onClick={(e) => e.stopPropagation()}
                      onCheckedChange={(next) => onChangePrefs({ ...prefs, showDebugInfo: next })}
                    />
                  </div>
                </div>
              </div>
            )}

            {tab === 'local' && (
              <DesktopSettings
                authorized={desktopAuthorized}
                unauthorizedReason={desktopUnauthorizedReason}
              />
            )}
            {tab === 'mcp' && (
              <div className="space-y-4">
                <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setMcpTab('local')}
                    className={cn(
                      'rounded-md px-3 py-1 transition-colors',
                      mcpTab === 'local'
                        ? 'bg-background font-medium text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    本机 MCP（stdio / HTTP）
                  </button>
                  <button
                    type="button"
                    disabled={offline}
                    onClick={() => {
                      if (!offline) setMcpTab('remote');
                    }}
                    className={cn(
                      'inline-flex items-center rounded-md px-3 py-1 transition-colors',
                      offline
                        ? 'cursor-not-allowed text-muted-foreground/70 opacity-60'
                        : mcpTab === 'remote'
                          ? 'bg-background font-medium text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <span>远程 MCP（云端）</span>
                    {offline && (
                      <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                        请登录
                      </span>
                    )}
                  </button>
                </div>
                {mcpTab === 'local' || offline ? (
                  <McpConfigPanel
                    authorized={desktopAuthorized}
                    unauthorizedReason={desktopUnauthorizedReason}
                    onNotice={setNotice}
                  />
                ) : (
                  <RemoteMcpPanel
                    onNotice={setNotice}
                  />
                )}
              </div>
            )}
            {tab === 'skills' && (
              <div className="space-y-4">
                <div className="space-y-1">
                  <div className="text-sm font-medium text-foreground">内置技能</div>
                  <p className="text-xs text-muted-foreground">
                    系统内置技能默认开启，在聊天输入框输入 <code className="rounded bg-muted px-1">/</code> 可查看与触发快捷指令。
                  </p>
                </div>
                <div className="divide-y divide-border rounded-xl border border-border bg-card">
                  <div className="flex items-start justify-between gap-4 p-4">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">上下文压缩</span>
                        <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-primary">/compact</code>
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                          系统必选
                        </span>
                      </div>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        当会话上下文达到当前模型输入上限的 90% 时自动调用 CompactAgent 生成交接摘要，下次对话从最新摘要续接（完整历史仍保留可向前追溯）；也可输入 <code className="rounded bg-muted px-1">/compact</code> 手动触发。
                      </p>
                    </div>
                    <Switch checked disabled aria-label="上下文压缩技能（默认开启，不可关闭）" className="mt-0.5 shrink-0" />
                  </div>
                </div>
                <CustomSkillsSection />
                <SkillMarketSourcesSection prefs={prefs} onChangePrefs={onChangePrefs} />
              </div>
            )}
            {tab === 'models' && (
              <ModelConfigPanel
                onNotice={setNotice}
                offline={offline}
              />
            )}

            {tab === 'about' && <DesktopUpdateSettings />}
          </div>
        </section>
      </div>
    </div>
  );
}

export default SettingsModal;
