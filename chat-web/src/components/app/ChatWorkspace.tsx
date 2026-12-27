import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Menu, PanelLeftOpen, X } from 'lucide-react';
import type { UseAuthResult } from '@/hooks/useAuth';
import { useChatWorkspace } from '@/hooks/useChatWorkspace';
import { ChatClient } from '@/lib/stream/client';
import { listCustomModels, type CustomModelItem } from '@/lib/api/auth';
import { listRemoteMcpServers, type RemoteMcpServer } from '@/lib/api/mcp';
import { applyTheme, loadPreferences, savePreferences, type UserPreferences } from '@/lib/preferences';
import type { AuthUser } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import Sidebar from '@/components/app/Sidebar';
import SettingsModal from '@/components/app/SettingsModal';
import MessageList from '@/components/chat/MessageList';
import Composer, { type ThinkingLevel } from '@/components/chat/Composer';
import { DEFAULT_THINKING_OPTIONS, type ModelOption, type ThinkingOption } from '@/components/chat/ModelThinkingSelect';
import { expandSkillTemplate, loadCustomSkills } from '@/lib/skills';

const BUILTIN_MASTER_MODELS: ModelOption[] = [
  { value: 'default-chat', label: 'DeepSeek V4.1 Flash（默认）' },
  { value: 'gpt-5-6-sol', label: 'GPT-5.6 Sol' },
  { value: 'gpt-6-1-sol', label: 'GPT-6.1 Sol' },
];

export interface ChatWorkspaceProps {
  auth: UseAuthResult;
  token: string;
}

function getSessionStatusBadge(
  sending: boolean,
  streamState: string,
  messages: Array<{ role: string; status: string; streaming: boolean; error?: string; content?: string }>,
): { label: string; variant: NonNullable<BadgeProps['variant']> } {
  const hasStreaming = messages.some((m) => m.streaming);
  if (hasStreaming && streamState === 'reconnecting') return { label: '重连中', variant: 'warning' };
  if (sending || hasStreaming) return { label: '执行中', variant: 'default' };
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  if (!lastAssistant) return { label: '已准备', variant: 'secondary' };
  const s = (lastAssistant.status || '').toLowerCase();
  if (s === 'canceled' || s === 'cancelled') return { label: '已取消', variant: 'secondary' };
  if (s === 'error' || s === 'failed' || lastAssistant.error) return { label: '失败', variant: 'destructive' };
  if (s === 'needs_approval') return { label: '待审批', variant: 'warning' };
  if (s === 'needs_clarification') return { label: '待补充', variant: 'warning' };
  if (s === 'background') return { label: '后台执行中', variant: 'accent' };
  if (s === 'success' || s === 'completed' || s === 'ok' || lastAssistant.content) {
    return { label: '已完成', variant: 'success' };
  }
  return { label: '已准备', variant: 'secondary' };
}

const NEW_SESSION_QUEUE_KEY = '__new__';

const EMPTY_QUEUE: string[] = [];

/**
 * 聊天工作区：会话、消息、流式订阅与全局提示。
 *
 * 整块懒加载——首屏是登录页，工作区代码在登录成功后才下载。
 */
export default function ChatWorkspace({ auth, token }: ChatWorkspaceProps) {
  const { user, authChecked } = auth;

  const clientRef = useRef<ChatClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new ChatClient({ token, userKey: 'anon' });
  }
  const client = clientRef.current;

  const scope = useMemo(() => ({
    userKey: user?.user_id || user?.email || user?.username || 'anon',
  }), [user]);

  const chat = useChatWorkspace(client, scope);
  const [composer, setComposer] = useState('');
  const [queuesBySession, setQueuesBySession] = useState<Record<string, string[]>>({});
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ihub_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = useCallback((next?: boolean) => {
    setSidebarCollapsed((prev) => {
      const value = typeof next === 'boolean' ? next : !prev;
      try { localStorage.setItem('ihub_sidebar_collapsed', value ? '1' : '0'); } catch { /* ignore */ }
      return value;
    });
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [prefs, setPrefs] = useState<UserPreferences>(() => loadPreferences());
  const [userOverride, setUserOverride] = useState<AuthUser | null>(null);
  const [remoteMcpServers, setRemoteMcpServers] = useState<RemoteMcpServer[]>([]);
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([]);
  const [selectedSlash, setSelectedSlash] = useState('');

  useEffect(() => {
    if (!token) {
      setRemoteMcpServers([]);
      return;
    }
    let alive = true;
    void listRemoteMcpServers()
      .then((list) => { if (alive) setRemoteMcpServers(list); })
      .catch(() => { /* ignore */ });
    return () => { alive = false; };
  }, [token, settingsOpen]);

  const mcpMentionItems = useMemo(
    () => remoteMcpServers
      .filter((s) => s.enabled)
      .map((s) => ({ id: s.id, name: s.name, toolCount: s.tools.length })),
    [remoteMcpServers],
  );
  const activeUser = userOverride || user;
  // Planner 已下线：DialogManager 对所有消息恒走 master_agent，前端不再做模式门控与切换。
  const [customModels, setCustomModels] = useState<CustomModelItem[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('ihub_master_model') || 'default-chat';
      if (saved === 'master-helium' || saved.startsWith('gemini-') || saved.startsWith('claude-')) {
        return 'default-chat';
      }
      return saved;
    } catch {
      return 'default-chat';
    }
  });
  useEffect(() => {
    if (!token) return;
    let alive = true;
    listCustomModels()
      .then((list) => {
        if (alive) setCustomModels(list);
      })
      .catch(() => { /* ignore optional custom models fetch failure */ });
    return () => { alive = false; };
  }, [token, settingsOpen]);
  const modelOptions = useMemo<ModelOption[]>(() => [
    ...BUILTIN_MASTER_MODELS,
    ...customModels.map((m) => ({
      value: m.id,
      label: m.model_name || m.model_id,
      // 级联选择器据此决定每个模型下挂哪些思考等级
      thinking: Boolean(m.thinking),
      thinkingLevels: (m.thinking_levels || [])
        .filter((lv) => lv && lv.key?.trim())
        .map((lv) => ({ key: lv.key, name: lv.name || lv.key })),
    })),
  ], [customModels]);
  const effectiveModelId = selectedModelId && selectedModelId !== 'default-chat'
    ? selectedModelId
    : undefined;
  const selectedCustomModel = useMemo(
    () => customModels.find((m) => m.id === selectedModelId) || null,
    [customModels, selectedModelId],
  );
  const showThinkingControl = selectedCustomModel ? Boolean(selectedCustomModel.thinking) : true;
  const thinkingOptions = useMemo<ThinkingOption[]>(() => {
    if (!selectedCustomModel) return DEFAULT_THINKING_OPTIONS;
    if (!selectedCustomModel.thinking) return [];
    const custom = (selectedCustomModel.thinking_levels || []).filter((lv) => lv && lv.key?.trim());
    return custom.length > 0 ? custom : DEFAULT_THINKING_OPTIONS;
  }, [selectedCustomModel]);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(() => {
    try {
      const saved = localStorage.getItem('ihub_master_thinking_level');
      if (saved) return saved;
      return localStorage.getItem('ihub_master_thinking') === '1' ? 'medium' : 'off';
    } catch {
      return 'off';
    }
  });
  // 模型与思考等级一起确定：切换模型时等级显式落位，不会被静默丢弃
  const handleChangeModel = useCallback((modelId: string, level: string) => {
    setSelectedModelId(modelId);
    setThinkingLevel(level);
    try { localStorage.setItem('ihub_master_model', modelId); } catch { /* ignore */ }
    try { localStorage.setItem('ihub_master_thinking_level', level); } catch { /* ignore */ }
  }, []);
  const activeThinkingLevel = showThinkingControl && thinkingOptions.some((o) => o.key === thinkingLevel)
    ? thinkingLevel
    : 'off';
  const effectiveThinking = showThinkingControl ? activeThinkingLevel !== 'off' : undefined;
  const effectiveEffort = showThinkingControl && activeThinkingLevel !== 'off'
    ? activeThinkingLevel
    : undefined;

  // 实时应用界面主题（跟随系统 / 亮色 / 暗色）
  useEffect(() => {
    applyTheme(prefs.theme);
    if (prefs.theme !== 'system' || typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [prefs.theme]);

  const handleChangePrefs = useCallback((next: UserPreferences) => {
    setPrefs(next);
    savePreferences(next);
  }, []);

  const queueKey = chat.currentSessionId || NEW_SESSION_QUEUE_KEY;
  const queuedMessages = queuesBySession[queueKey] ?? EMPTY_QUEUE;
  const isGenerating = chat.sending || chat.messages.some((m) => m.streaming);

  const sessionStats = useMemo(() => {
    let input = 0;
    let output = 0;
    let cached = 0;
    let hasUsage = false;
    for (const m of chat.messages) {
      if (m.role !== 'assistant' || !m.usage) continue;
      if (m.usage.inputTokens !== undefined || m.usage.outputTokens !== undefined) {
        hasUsage = true;
        input += m.usage.inputTokens ?? 0;
        output += m.usage.outputTokens ?? 0;
        cached += m.usage.cachedTokens ?? 0;
      }
    }
    if (!hasUsage) return null;
    const total = input + output;
    const cacheRate = input > 0 && cached > 0 ? Math.min(100, (cached / input) * 100) : null;
    return { input, output, cached, total, cacheRate };
  }, [chat.messages]);

  const statusBadge = useMemo(
    () => getSessionStatusBadge(chat.sending, chat.streamState, chat.messages),
    [chat.sending, chat.streamState, chat.messages],
  );

  // 客户端身份跟随登录态更新
  useEffect(() => {
    client.update({ token, userKey: scope.userKey });
  }, [client, token, scope.userKey]);

  // 身份失效时中止所有流式连接，并清空聊天视图：
  // 否则重新登录（可能是另一账号）后，上一账号的会话与卡片仍残留在界面上。
  useEffect(() => {
    auth.setOnUnauthorized(() => {
      setQueuesBySession({});
      chat.abortAllStreams();
      chat.clearAll();
    });
  }, [auth, chat.abortAllStreams, chat.clearAll]);

  const restoredSessionRef = useRef(false);

  // 登录后加载会话；首次就绪时按 URL ?sessionId= 恢复原会话；登录态变化时同样重新拉取
  useEffect(() => {
    if (!authChecked || !token) return;
    void chat.refreshSessions().then((list) => {
      if (restoredSessionRef.current) return;
      restoredSessionRef.current = true;
      const urlSid = chat.getSessionIdFromUrl();
      if (!urlSid) return;
      const exists = list.some((s) => String(s.session_id || s.id || '') === urlSid);
      if (exists) {
        void chat.selectSession(urlSid);
      } else {
        chat.clearSessionIdInUrl();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authChecked, token]);

  // 订阅用户维度通知流（后台任务完成通知）
  useEffect(() => {
    if (!authChecked || !token) return undefined;
    const cleanup = chat.connectUserStream(token);
    return cleanup;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authChecked, token]);

  // 卸载时中止所有流
  useEffect(() => () => {
    chat.abortAllStreams();
  }, [chat.abortAllStreams]);

  const handleSend = useCallback((serialized?: string) => {
    const rawText = (typeof serialized === 'string' ? serialized : composer).trim();
    const slash = selectedSlash;
    const matchedSkill = slash && slash !== '/compact'
      ? loadCustomSkills().find((s) => s.enabled && s.command === slash)
      : undefined;
    const effectiveRawText = matchedSkill ? expandSkillTemplate(matchedSkill.template, rawText) : rawText;
    if (!effectiveRawText && !slash) return;
    if (slash === '/compact' || rawText === '/compact') {
      setComposer('');
      setSelectedSlash('');
      setSelectedMcpIds([]);
      if (!chat.currentSessionId) {
        chat.setToast('当前还没有可压缩的会话消息');
        return;
      }
      void chat.sendAction({
        type: 'compact',
        payload: effectiveModelId ? { model_id: effectiveModelId } : {},
      }).then(() => {
        if (chat.currentSessionId) void chat.refreshMessages(chat.currentSessionId);
      }).catch((err: unknown) => {
        chat.setToast(`上下文压缩失败：${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    const mcpIds = selectedMcpIds;
    const mentionPrefix = mcpMentionItems
      .filter((item) => mcpIds.includes(item.id))
      .map((item) => `@${item.name}`)
      .filter((tag) => !effectiveRawText.includes(tag))
      .join(' ');
    const text = mentionPrefix ? `${mentionPrefix} ${effectiveRawText}` : effectiveRawText;
    setComposer('');
    setSelectedSlash('');
    setSelectedMcpIds([]);
    if (isGenerating && prefs.sendMode === 'queue') {
      setQueuesBySession((prev) => ({
        ...prev,
        [queueKey]: [...(prev[queueKey] ?? EMPTY_QUEUE), text],
      }));
      return;
    }
    const extensions = mcpIds.length > 0 ? { remote_mcp_ids: mcpIds } : undefined;
    void chat.send(text, effectiveModelId, effectiveThinking, effectiveEffort, extensions);
  }, [chat, composer, effectiveEffort, effectiveModelId, effectiveThinking, isGenerating, mcpMentionItems, prefs.sendMode, queueKey, selectedMcpIds, selectedSlash]);

  const handleRemoveQueued = useCallback((index: number) => {
    setQueuesBySession((prev) => {
      const list = prev[queueKey];
      if (!list) return prev;
      const next = list.filter((_, i) => i !== index);
      if (next.length === 0) {
        const { [queueKey]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [queueKey]: next };
    });
  }, [queueKey]);

  // 当前会话回复生成结束后，按顺序自动发送该会话待发送队列中的下一条消息
  useEffect(() => {
    if (!token || isGenerating || queuedMessages.length === 0) return;
    const [next, ...rest] = queuedMessages;
    setQueuesBySession((prev) => {
      const current = prev[queueKey];
      if (!current || current.length === 0) return prev;
      if (rest.length === 0) {
        const { [queueKey]: _, ...others } = prev;
        return others;
      }
      return { ...prev, [queueKey]: rest };
    });
    void chat.send(next, effectiveModelId, effectiveThinking, effectiveEffort);
  }, [token, isGenerating, queueKey, queuedMessages, chat, effectiveModelId, effectiveThinking, effectiveEffort]);

  const handleLogout = useCallback(async () => {
    setQueuesBySession({});
    chat.abortAllStreams();
    chat.clearAll();
    await auth.logout();
  }, [auth, chat]);

  return (
    <div className={sidebarCollapsed ? 'ihub-shell is-collapsed' : 'ihub-shell'}>
      {sidebarOpen && (
        <div
          className="ihub-shell__backdrop"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      <div className={sidebarOpen ? 'ihub-shell__sidebar is-open' : 'ihub-shell__sidebar'}>
        <Sidebar
          user={activeUser}
          sessions={chat.sessions}
          currentSessionId={chat.currentSessionId}
          onSelect={(id) => {
            setSidebarOpen(false);
            void chat.selectSession(id);
          }}
          onDelete={(id) => {
            setQueuesBySession((prev) => {
              if (!(id in prev)) return prev;
              const { [id]: _, ...rest } = prev;
              return rest;
            });
            void chat.deleteSession(id);
          }}
          onNew={() => {
            setSidebarOpen(false);
            chat.newChat();
          }}
          onLogout={() => setLogoutConfirmOpen(true)}
          onRefresh={() => void chat.refreshSessions()}
          onOpenSettings={() => {
            setSidebarOpen(false);
            setSettingsOpen(true);
          }}
          onCollapse={() => {
            if (window.matchMedia('(max-width: 860px)').matches) {
              setSidebarOpen(false);
            } else {
              toggleSidebarCollapsed(true);
            }
          }}
          refreshing={chat.refreshingSessions}
        />
      </div>

      <main className="ihub-shell__main">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 bg-background/80 px-4 backdrop-blur">
          <div className="flex min-w-0 items-center gap-2">
            {/* 移动端抽屉切换（与 structure.scss 的 860px 断点对齐） */}
            <Button
              variant="ghost"
              size="icon"
              className="min-[861px]:hidden"
              onClick={() => setSidebarOpen((v) => !v)}
              aria-label="切换会话列表"
            >
              {sidebarOpen ? <X /> : <Menu />}
            </Button>
            {/* 桌面端折叠后展开入口 */}
            {sidebarCollapsed && (
              <Button
                variant="ghost"
                size="icon"
                className="hidden min-[861px]:inline-flex"
                onClick={() => toggleSidebarCollapsed(false)}
                aria-label="展开侧边栏"
                title="展开侧边栏"
              >
                <PanelLeftOpen />
              </Button>
            )}
            <span className="truncate text-sm font-medium">
              {chat.currentSessionId ? `会话 ${chat.currentSessionId.slice(0, 12)}…` : '新会话'}
            </span>
            <Badge variant={statusBadge.variant} className="text-[10px]">
              {statusBadge.label}
            </Badge>
            {sessionStats && (
              <span
                className="hidden items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2.5 py-0.5 text-[11px] tabular-nums text-muted-foreground sm:inline-flex"
                title={`当前会话累计：输入 ${sessionStats.input.toLocaleString()} / 输出 ${sessionStats.output.toLocaleString()} Tokens${sessionStats.cached > 0 ? ` / 缓存 ${sessionStats.cached.toLocaleString()}` : ''}`}
              >
                <span>{sessionStats.total.toLocaleString()} tok</span>
                {sessionStats.cacheRate !== null && (
                  <span className="text-primary">缓存 {sessionStats.cacheRate.toFixed(0)}%</span>
                )}
              </span>
            )}
          </div>
        </header>

        {chat.banner && (
          <Alert className="mx-4 mt-3 py-2 text-xs">
            <AlertDescription className="flex items-center justify-between gap-2">
              <span>{chat.banner}</span>
              <button
                type="button"
                onClick={() => chat.setBanner('')}
                className="shrink-0 text-xs text-primary hover:underline"
              >
                关闭
              </button>
            </AlertDescription>
          </Alert>
        )}

        {chat.toast && (
          <Alert variant="destructive" className="mx-4 mt-3 py-2 text-xs">
            <AlertDescription className="flex items-center justify-between gap-2">
              <span>{chat.toast}</span>
              <button
                type="button"
                onClick={() => chat.setToast('')}
                className="shrink-0 text-xs underline"
              >
                知道了
              </button>
            </AlertDescription>
          </Alert>
        )}

        <MessageList
          messages={chat.messages}
          currentSessionId={chat.currentSessionId}
          client={client}
          scope={scope}
          hasMore={chat.hasMoreMessages}
          loadingMore={chat.loadingMore}
          onLoadMore={() => void chat.loadMoreMessages()}
          pendingStates={chat.pendingStates}
          onApprove={chat.approve}
          onReject={chat.reject}
          onClarificationAction={(type, askId, payload) => chat.sendAction({
            type,
            target_id: askId,
            payload,
          })}
          onClientEventState={chat.onClientEventState}
          onRefresh={() => {
            if (chat.currentSessionId) void chat.refreshMessages(chat.currentSessionId, { reconnect: false });
          }}
          onCancel={(runId) => void chat.cancelRun(runId)}
          onRegenerate={(replyToMessageId) => void chat.regenerate(replyToMessageId)}
          onCallbackEvent={(messageId, runId, payload) => chat.sendAction({
            type: payload.type || 'callback',
            target_id: messageId,
            event_key: payload.event_name,
            payload: {
              event_id: payload.event_id,
              event_name: payload.event_name,
              event_data: payload.event_data,
              value: payload.value,
              run_id: runId,
              ...(payload.target ? { target: payload.target } : {}),
            },
          })}
          onRetryPending={() => {
            if (chat.currentSessionId) void chat.refreshMessages(chat.currentSessionId, { reconnect: false });
          }}
          showDebugInfo={prefs.showDebugInfo}
          onCallbackError={(err) => {
            chat.setToast(`操作提交失败：${err instanceof Error ? err.message : String(err)}`);
          }}
        />

        <Composer
          value={composer}
          onChange={setComposer}
          onSend={handleSend}
          disabled={!token}
          busy={isGenerating}
          queuedMessages={queuedMessages}
          onRemoveQueued={handleRemoveQueued}
          sendShortcut={prefs.sendShortcut}
          sendMode={prefs.sendMode}
          modelOptions={modelOptions}
          selectedModelId={selectedModelId}
          thinkingLevel={activeThinkingLevel}
          onChangeModel={handleChangeModel}
          mcpItems={mcpMentionItems}
          selectedMcpIds={selectedMcpIds}
          onChangeSelectedMcpIds={setSelectedMcpIds}
          selectedSlash={selectedSlash}
          onChangeSelectedSlash={setSelectedSlash}
          centered={!chat.currentSessionId}
        />
      </main>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        user={activeUser}
        prefs={prefs}
        onChangePrefs={handleChangePrefs}
        onUserUpdated={(u) => setUserOverride(u)}
      />

      <ConfirmDialog
        open={logoutConfirmOpen}
        title="退出登录"
        description="确定要退出当前账号吗？"
        confirmText="退出登录"
        cancelText="取消"
        destructive
        onCancel={() => setLogoutConfirmOpen(false)}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          void handleLogout();
        }}
      />
    </div>
  );
}
