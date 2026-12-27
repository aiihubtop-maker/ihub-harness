import { desktopScope, useDesktopAccess } from './DesktopTools';
import type { DesktopScope } from '@/desktop/tools';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Globe, Menu, PanelLeftOpen, X } from 'lucide-react';
import { listen } from '@tauri-apps/api/event';
import { BrowserPanel } from '@/components/app/BrowserPanel';
import type { UseAuthResult } from '@/hooks/useAuth';
import { createDesktopAutoRuntime, useChatWorkspace, type DesktopAccessView } from '@/hooks/useChatWorkspace';
import { ChatClient } from '@/lib/stream/client';
import { listCustomModels, type CustomModelItem } from '@/lib/api/auth';
import { listLocalModels } from '@/lib/localModels';
import {
  buildOfflineContextMessages,
  createOfflineCompactSummaryMessage,
  estimateOfflineContextTokens,
  executeOfflineDesktopToolCall,
  loadOfflineSessions,
  newOfflineId,
  saveOfflineSessions,
  streamOpenAIChat,
  summarizeOfflineContext,
  toOfflineSessionSummaries,
  type OfflineSessionRecord,
  type OpenAIChatMessage,
} from '@/lib/offlineChat';
import { listRemoteMcpServers, type RemoteMcpServer } from '@/lib/api/mcp';
import { estimateInputTokens, listMcpServers, type McpServerView } from '@/desktop/mcp';
import { applyTheme, loadPreferences, savePreferences, type UserPreferences } from '@/lib/preferences';
import type { AuthUser, ChatMessage, MessageUsage, ResponseMode, ToolStep } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { HOST_EVENT_NEW_CHAT, isDesktopHost, onHostEvent } from '@/desktop/host';
import { useDesktopNotifications } from '@/desktop/useDesktopNotifications';
import Sidebar from '@/components/app/Sidebar';
import SettingsModal from '@/components/app/SettingsModal';
import MessageList from '@/components/chat/MessageList';
import Composer, { type AttachedPathItem, type ThinkingLevel } from '@/components/chat/Composer';
import { DEFAULT_THINKING_OPTIONS, type ModelOption, type ThinkingOption } from '@/components/chat/ModelThinkingSelect';
import { Tip } from '@/components/ui/tooltip';
import { expandSkillTemplate, loadCustomSkills } from '@/lib/skills';

const BUILTIN_MASTER_MODELS: ModelOption[] = [
  { value: 'default-chat', label: 'DeepSeek V4.1 Flash（默认）' },
  { value: 'gpt-5-6-sol', label: 'GPT-5.6 Sol' },
  { value: 'gpt-6-1-sol', label: 'GPT-6.1 Sol' },
];

export interface ChatWorkspaceProps {
  auth: UseAuthResult;
  token: string;
  offline?: boolean;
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

/** 排队消息在入队时冻结本地能力快照，之后切换工作区或开关不扩大其权限。 */
interface QueuedMessage {
  text: string;
  desktop?: DesktopScope;
  remoteMcpIds?: string[];
}

const EMPTY_QUEUE: QueuedMessage[] = [];

/**
 * 聊天工作区：会话、消息、流式订阅与全局提示。
 *
 * 整块懒加载——首屏是登录页，工作区代码在登录成功后才下载。
 */
export default function ChatWorkspace({ auth, token, offline = false }: ChatWorkspaceProps) {
  const { user, authChecked } = auth;

  const clientRef = useRef<ChatClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new ChatClient({ token, userKey: 'anon' });
  }
  const client = clientRef.current;

  const scope = useMemo(() => ({
    userKey: user?.user_id || user?.email || user?.username || 'anon',
  }), [user]);

  // 自动执行依赖读取器：只读本机内存中的权限、工作目录与工具开关，不持久化授权/模式/轮次。
  const desktopAccess = useDesktopAccess();
  const desktopViewRef = useRef<DesktopAccessView>({
    authorized: false,
    mode: '',
    workspace: '',
    fullAccess: false,
    enabledTools: [],
    registry: [],
  });
  const desktopRuntime = useMemo(() => createDesktopAutoRuntime(() => desktopViewRef.current), []);
  const chat = useChatWorkspace(client, scope, desktopRuntime);
  // 桌面端：窗口不在前台时，把回复完成/待审批/待补充转成系统通知
  useDesktopNotifications(chat.messages);
  const [composer, setComposer] = useState('');
  const [queuesBySession, setQueuesBySession] = useState<Record<string, QueuedMessage[]>>({});
  const responseMode: ResponseMode = 'stream';
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // 桌面端：托盘菜单「新建会话」经宿主事件触发
  useEffect(() => onHostEvent(HOST_EVENT_NEW_CHAT, () => {
    setSidebarOpen(false);
    chat.newChat();
  }), [chat.newChat]);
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
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserUrl, setBrowserUrl] = useState('');

  useEffect(() => {
    if (!isDesktopHost()) return undefined;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void listen<{ open: boolean; url: string }>('browser://state', (event) => {
      if (!alive) return;
      const payload = event.payload;
      setBrowserOpen(Boolean(payload?.open));
      setBrowserUrl(payload?.url || '');
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    }).catch(() => { /* ignore */ });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
  const [prefs, setPrefs] = useState<UserPreferences>(() => loadPreferences());
  const [userOverride, setUserOverride] = useState<AuthUser | null>(null);
  const [offlineSessions, setOfflineSessions] = useState<OfflineSessionRecord[]>(() => (offline ? loadOfflineSessions() : []));
  const [offlineCurrentId, setOfflineCurrentId] = useState('');
  const [offlineSending, setOfflineSending] = useState(false);
  const offlineAbortRef = useRef<AbortController | null>(null);
  const [remoteMcpServers, setRemoteMcpServers] = useState<RemoteMcpServer[]>([]);
  const [localMcpServers, setLocalMcpServers] = useState<McpServerView[]>([]);
  const [selectedMcpKeys, setSelectedMcpKeys] = useState<string[]>([]);
  const [selectedSlash, setSelectedSlash] = useState('');
  const [attachedPaths, setAttachedPaths] = useState<AttachedPathItem[]>([]);

  useEffect(() => {
    if (!token || offline) {
      setRemoteMcpServers([]);
      return;
    }
    let alive = true;
    void listRemoteMcpServers()
      .then((list) => { if (alive) setRemoteMcpServers(list); })
      .catch(() => { /* ignore */ });
    return () => { alive = false; };
  }, [token, offline, settingsOpen]);

  useEffect(() => {
    if (!isDesktopHost()) return;
    let alive = true;
    void listMcpServers()
      .then((list) => { if (alive) setLocalMcpServers(list); })
      .catch(() => { /* ignore */ });
    return () => { alive = false; };
  }, [settingsOpen]);

  const mcpMentionItems = useMemo(() => {
    const remoteItems = remoteMcpServers
      .filter((s) => s.enabled)
      .map((s) => ({
        key: `remote:${s.id}`,
        id: s.id,
        name: s.name,
        source: 'remote' as const,
        toolCount: s.tools.length,
      }));
    const localItems = localMcpServers
      .filter((s) => s.enabled)
      .map((s) => ({
        key: `local:${s.id}`,
        id: s.id,
        name: s.name,
        source: 'local' as const,
        toolCount: s.tools.filter((t) => t.available).length,
      }));
    return [...remoteItems, ...localItems];
  }, [remoteMcpServers, localMcpServers]);
  const activeUser = userOverride || user;
  // Planner 已下线：在线消息恒走 master_agent，不再做 normal/master 模式门控。
  // 本机工具仍单独受 master_agent.desktop_tools 权益门控（审批与原生执行逻辑不变）。
  const hasDesktopToolsFeature = Boolean(activeUser?.features?.includes('master_agent.desktop_tools'));
  const localAllowed = offline || hasDesktopToolsFeature;
  // 当前有效执行目录：完全访问取原生默认目录，受限模式取已选工作区。
  const desktopWorkspace = desktopAccess.mode === 'full_access'
    ? (desktopAccess.settings.full_access && !desktopAccess.defaultWorkspaceError ? desktopAccess.defaultWorkspace : '')
    : desktopAccess.workspace;
  desktopViewRef.current = {
    authorized: localAllowed && isDesktopHost(),
    mode: desktopAccess.mode,
    workspace: desktopWorkspace,
    fullAccess: desktopAccess.settings.full_access,
    enabledTools: desktopAccess.settings.tools,
    registry: desktopAccess.registry,
  };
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
    if (offline) {
      setCustomModels(listLocalModels());
      return;
    }
    if (!token) return;
    let alive = true;
    listCustomModels()
      .then((list) => {
        if (alive) setCustomModels(list);
      })
      .catch(() => { /* ignore optional custom models fetch failure */ });
    return () => { alive = false; };
  }, [token, offline, settingsOpen]);
  const modelOptions = useMemo<ModelOption[]>(() => [
    ...(offline ? [] : BUILTIN_MASTER_MODELS),
    ...customModels.map((m) => ({
      value: m.id,
      label: m.model_name || m.model_id,
      // 级联选择器据此决定每个模型下挂哪些思考等级
      thinking: Boolean(m.thinking),
      thinkingLevels: (m.thinking_levels || [])
        .filter((lv) => lv && lv.key?.trim())
        .map((lv) => ({ key: lv.key, name: lv.name || lv.key })),
    })),
  ], [offline, customModels]);
  // 离线模式下若当前选中项不在本地模型列表中，自动回退到第一个本地模型
  useEffect(() => {
    if (!offline) return;
    if (customModels.length === 0) return;
    if (!customModels.some((m) => m.id === selectedModelId)) {
      const next = customModels[0].id;
      setSelectedModelId(next);
      try { localStorage.setItem('ihub_master_model', next); } catch { /* ignore */ }
    }
  }, [offline, customModels, selectedModelId]);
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

  const offlineCurrentSession = useMemo(
    () => (offline ? offlineSessions.find((s) => s.id === offlineCurrentId) || null : null),
    [offline, offlineSessions, offlineCurrentId],
  );
  const offlineSessionSummaries = useMemo(
    () => (offline ? toOfflineSessionSummaries(offlineSessions) : []),
    [offline, offlineSessions],
  );
  const activeSessionId = offline ? offlineCurrentId : chat.currentSessionId;
  const activeMessages = offline ? (offlineCurrentSession?.messages ?? []) : chat.messages;
  const activeSessions = offline ? offlineSessionSummaries : chat.sessions;
  const queueKey = activeSessionId || NEW_SESSION_QUEUE_KEY;
  const queuedMessages = queuesBySession[queueKey] ?? EMPTY_QUEUE;
  const isGenerating = offline
    ? offlineSending
    : (chat.sending || chat.messages.some((m) => m.streaming));

  const updateOfflineSessions = useCallback((updater: (prev: OfflineSessionRecord[]) => OfflineSessionRecord[]) => {
    setOfflineSessions((prev) => {
      const next = updater(prev);
      saveOfflineSessions(next);
      return next;
    });
  }, []);

  const sessionStats = useMemo(() => {
    let input = 0;
    let output = 0;
    let cached = 0;
    let hasUsage = false;
    for (const m of activeMessages) {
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
  }, [activeMessages]);

  const statusBadge = useMemo(
    () => (offline
      ? (offlineSending ? { label: '生成中', variant: 'default' as const } : { label: '离线模式', variant: 'secondary' as const })
      : getSessionStatusBadge(chat.sending, chat.streamState, chat.messages)),
    [offline, offlineSending, chat.sending, chat.streamState, chat.messages],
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
    if (!authChecked || !token || offline) return;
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
  }, [authChecked, token, offline]);

  // 订阅用户维度通知流（后台任务通知）：只更新会话内容并打未读红点，不弹横幅与系统通知
  useEffect(() => {
    if (!authChecked || !token || offline) return undefined;
    return chat.connectUserStream(token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authChecked, token, offline]);

  // 卸载时中止所有流
  useEffect(() => () => {
    offlineAbortRef.current?.abort();
    chat.abortAllStreams();
  }, [chat.abortAllStreams]);

  const handleOfflineCancel = useCallback(() => {
    offlineAbortRef.current?.abort();
    offlineAbortRef.current = null;
    setOfflineSending(false);
  }, []);

  const handleOfflineCompact = useCallback(async () => {
    if (offlineSending) return;
    if (!offlineCurrentId) {
      chat.setToast('当前还没有可压缩的离线会话消息');
      return;
    }
    const targetModel = selectedCustomModel || customModels.find((m) => m.provider === 'openai') || customModels[0];
    if (!targetModel) {
      chat.setToast('请先在「设置 → 模型配置」中添加一个 OpenAI 兼容模型');
      setSettingsOpen(true);
      return;
    }
    if (targetModel.provider !== 'openai') {
      chat.setToast('离线模式当前仅支持 OpenAI 兼容协议，请选择或添加 OpenAI 模型');
      return;
    }
    const session = offlineSessions.find((s) => s.id === offlineCurrentId);
    if (!session || session.messages.length === 0) {
      chat.setToast('当前还没有可压缩的离线会话消息');
      return;
    }

    const abortController = new AbortController();
    offlineAbortRef.current = abortController;
    setOfflineSending(true);
    chat.setToast('');
    try {
      const summary = await summarizeOfflineContext({
        model: targetModel,
        messages: session.messages,
        signal: abortController.signal,
      });
      const nowIso = new Date().toISOString();
      const summaryMsg = createOfflineCompactSummaryMessage(summary, nowIso);
      updateOfflineSessions((prev) => prev.map((s) => (
        s.id === session.id
          ? { ...s, updated_at: nowIso, messages: [...s.messages, summaryMsg] }
          : s
      )));
      chat.setBanner('已压缩当前离线会话上下文，摘要已保存在本地。');
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      if (!aborted) {
        chat.setToast(`上下文压缩失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (offlineAbortRef.current === abortController) {
        offlineAbortRef.current = null;
      }
      setOfflineSending(false);
    }
  }, [offlineSending, offlineCurrentId, selectedCustomModel, customModels, offlineSessions, chat, updateOfflineSessions]);

  const runOfflineStreamLoop = useCallback(async ({
    sessionId,
    assistantId,
    targetModel,
    initialMessages,
    desktop,
    nowMs,
    abortController,
  }: {
    sessionId: string;
    assistantId: string;
    targetModel: CustomModelItem;
    initialMessages: OpenAIChatMessage[];
    desktop?: DesktopScope;
    nowMs: number;
    abortController: AbortController;
  }) => {
    const MAX_TOOL_ROUNDS = 10;
    const openAITools = desktop?.manifest?.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      },
    }));
    const workingMessages: OpenAIChatMessage[] = [...initialMessages];
    const toolSteps: ToolStep[] = [];
    let accumulated = '';
    let reasoningAcc = '';
    let firstTokenMs: number | undefined;
    let totalUsage: MessageUsage | undefined;

    const patchAssistant = (patch: Partial<ChatMessage>, persist = false) => {
      const apply = (prev: OfflineSessionRecord[]) => prev.map((s) => (
        s.id === sessionId
          ? {
            ...s,
            ...(persist ? { updated_at: new Date().toISOString() } : {}),
            messages: s.messages.map((m) => (m.id === assistantId ? { ...m, ...patch } : m)),
          }
          : s
      ));
      if (persist) updateOfflineSessions(apply);
      else setOfflineSessions(apply);
    };

    const mergeUsage = (u?: MessageUsage) => {
      if (!u) return;
      totalUsage = {
        inputTokens: (totalUsage?.inputTokens ?? 0) + (u.inputTokens ?? 0),
        outputTokens: (totalUsage?.outputTokens ?? 0) + (u.outputTokens ?? 0),
        cachedTokens: (totalUsage?.cachedTokens ?? 0) + (u.cachedTokens ?? 0),
      };
    };

    try {
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        let roundContent = '';
        let roundReasoning = '';
        const result = await streamOpenAIChat({
          model: targetModel,
          messages: workingMessages,
          tools: openAITools,
          thinkingLevel: activeThinkingLevel,
          signal: abortController.signal,
          onReasoningDelta: (delta) => {
            roundReasoning += delta;
            reasoningAcc += delta;
            if (firstTokenMs === undefined) firstTokenMs = Date.now() - nowMs;
            if (!accumulated) {
              patchAssistant({
                content: reasoningAcc,
                firstTokenMs,
                streaming: true,
                toolSteps: toolSteps.length > 0 ? [...toolSteps] : undefined,
              });
            }
          },
          onDelta: (delta) => {
            roundContent += delta;
            accumulated += delta;
            if (firstTokenMs === undefined) firstTokenMs = Date.now() - nowMs;
            patchAssistant({
              content: accumulated,
              firstTokenMs,
              streaming: true,
              toolSteps: toolSteps.length > 0 ? [...toolSteps] : undefined,
            });
          },
        });
        mergeUsage(result.usage);
        const finalRoundContent = result.content || roundContent;
        const finalRoundReasoning = result.reasoning || roundReasoning;
        if (!accumulated && finalRoundContent) accumulated = finalRoundContent;
        if (!reasoningAcc && finalRoundReasoning) reasoningAcc = finalRoundReasoning;

        if (!result.toolCalls || result.toolCalls.length === 0 || !desktop || round === MAX_TOOL_ROUNDS) {
          const finalText = accumulated || reasoningAcc;
          patchAssistant({
            content: finalText,
            status: 'completed',
            streaming: false,
            firstTokenMs,
            durationMs: Date.now() - nowMs,
            usage: totalUsage,
            toolSteps: toolSteps.length > 0 ? [...toolSteps] : undefined,
          }, true);
          return;
        }

        // 记录模型发出的 tool_calls，经 Tauri 原生层执行并回传结果继续生成
        workingMessages.push({
          role: 'assistant',
          content: finalRoundContent || null,
          tool_calls: result.toolCalls,
        });

        for (const tc of result.toolCalls) {
          if (abortController.signal.aborted) {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const stepIdx = toolSteps.length;
          toolSteps.push({
            name: tc.function.name,
            toolCallId: tc.id,
            status: 'started',
            displayStatus: 'executing',
          });
          patchAssistant({
            content: accumulated || reasoningAcc,
            streaming: true,
            toolSteps: [...toolSteps],
          });

          const execRes = await executeOfflineDesktopToolCall(tc, desktop);
          toolSteps[stepIdx] = {
            ...toolSteps[stepIdx],
            status: execRes.ok ? 'completed' : 'failed',
            displayStatus: execRes.ok ? 'completed' : 'failed',
            durationMs: execRes.durationMs,
            resultBytes: execRes.content.length,
          };
          patchAssistant({
            content: accumulated || reasoningAcc,
            streaming: true,
            toolSteps: [...toolSteps],
          });

          workingMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: execRes.content,
          });
        }
      }
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      const errMsg = aborted ? '' : (err instanceof Error ? err.message : String(err));
      patchAssistant({
        content: accumulated || reasoningAcc,
        status: aborted ? 'canceled' : 'error',
        error: errMsg || undefined,
        streaming: false,
        firstTokenMs,
        durationMs: Date.now() - nowMs,
        usage: totalUsage,
        toolSteps: toolSteps.length > 0 ? [...toolSteps] : undefined,
      }, true);
      if (!aborted && errMsg) chat.setToast(errMsg);
    } finally {
      if (offlineAbortRef.current === abortController) {
        offlineAbortRef.current = null;
      }
      setOfflineSending(false);
    }
  }, [activeThinkingLevel, chat, updateOfflineSessions]);

  const handleOfflineSend = useCallback(async (text: string, desktop?: DesktopScope, localMcpIds?: string[]) => {
    if (offlineSending) return;
    const targetModel = selectedCustomModel || customModels.find((m) => m.provider === 'openai') || customModels[0];
    if (!targetModel) {
      chat.setToast('请先在「设置 → 模型配置」中添加一个 OpenAI 兼容模型');
      setSettingsOpen(true);
      return;
    }
    if (targetModel.provider !== 'openai') {
      chat.setToast('离线模式当前仅支持 OpenAI 兼容协议，请选择或添加 OpenAI 模型');
      return;
    }

    chat.setToast('');
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const sessionId = offlineCurrentId || newOfflineId('offline_s');
    const isNew = !offlineCurrentId;
    const runId = newOfflineId('offline_r');
    const userMsg: ChatMessage = {
      id: newOfflineId('offline_m'),
      role: 'user',
      content: text,
      runId,
      replyToMessageId: '',
      events: [],
      approval: null,
      clarification: null,
      status: 'completed',
      streaming: false,
      persisted: true,
      historical: false,
      createdAt: nowIso,
      ...(localMcpIds && localMcpIds.length > 0 ? { localMcpIds } : {}),
    };
    const assistantId = newOfflineId('offline_m');
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      runId,
      replyToMessageId: userMsg.id,
      events: [],
      approval: null,
      clarification: null,
      status: 'streaming',
      streaming: true,
      persisted: true,
      historical: false,
      createdAt: nowIso,
      startedAtMs: nowMs,
    };

    const existingMsgs = offlineSessions.find((s) => s.id === sessionId)?.messages ?? [];
    const maxInputTokens = targetModel.max_input_tokens && targetModel.max_input_tokens > 0
      ? targetModel.max_input_tokens
      : 128000;
    const autoCompactThreshold = Math.floor(maxInputTokens * 0.9);
    const abortController = new AbortController();
    offlineAbortRef.current = abortController;
    setOfflineSending(true);

    let effectiveHistoryMsgs = existingMsgs;
    let autoSummaryMsg: ChatMessage | null = null;
    if (existingMsgs.length > 0 && estimateOfflineContextTokens(existingMsgs, text) >= autoCompactThreshold) {
      try {
        const summary = await summarizeOfflineContext({
          model: targetModel,
          messages: existingMsgs,
          signal: abortController.signal,
        });
        autoSummaryMsg = createOfflineCompactSummaryMessage(summary, new Date().toISOString());
        effectiveHistoryMsgs = [...existingMsgs, autoSummaryMsg];
        chat.setBanner('上下文接近模型上限，已自动压缩较早对话并保存在本地。');
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          if (offlineAbortRef.current === abortController) offlineAbortRef.current = null;
          setOfflineSending(false);
          return;
        }
        // 自动压缩失败不阻断本轮对话，仅提示用户
        chat.setToast(`自动压缩失败，将继续尝试发送：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const historyForRequest = buildOfflineContextMessages([...effectiveHistoryMsgs, userMsg]);
    const appendedMsgs = autoSummaryMsg ? [autoSummaryMsg, userMsg, assistantMsg] : [userMsg, assistantMsg];

    const title = text.trim().slice(0, 28) || '新对话';
    updateOfflineSessions((prev) => {
      if (isNew || !prev.some((s) => s.id === sessionId)) {
        return [
          { id: sessionId, title, created_at: nowIso, updated_at: nowIso, messages: appendedMsgs },
          ...prev,
        ];
      }
      return prev.map((s) => (
        s.id === sessionId
          ? { ...s, updated_at: nowIso, messages: [...s.messages, ...appendedMsgs] }
          : s
      ));
    });
    if (isNew) setOfflineCurrentId(sessionId);

    await runOfflineStreamLoop({
      sessionId,
      assistantId,
      targetModel,
      initialMessages: historyForRequest,
      desktop,
      nowMs,
      abortController,
    });
  }, [offlineSending, selectedCustomModel, customModels, chat, offlineCurrentId, offlineSessions, updateOfflineSessions, runOfflineStreamLoop]);

  const handleOfflineRegenerate = useCallback(async (replyToMessageId: string) => {
    if (offlineSending) return;
    if (!offlineCurrentId) return;
    const session = offlineSessions.find((s) => s.id === offlineCurrentId);
    if (!session || session.messages.length === 0) return;
    const targetModel = selectedCustomModel || customModels.find((m) => m.provider === 'openai') || customModels[0];
    if (!targetModel) {
      chat.setToast('请先在「设置 → 模型配置」中添加一个 OpenAI 兼容模型');
      setSettingsOpen(true);
      return;
    }
    if (targetModel.provider !== 'openai') {
      chat.setToast('离线模式当前仅支持 OpenAI 兼容协议，请选择或添加 OpenAI 模型');
      return;
    }

    let targetIdx = session.messages.findIndex((m) => m.id === replyToMessageId && m.role === 'user');
    if (targetIdx < 0) {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        if (session.messages[i].role === 'user') {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx < 0) return;

    const targetUserMsg = session.messages[targetIdx];
    const baseMsgs = session.messages.slice(0, targetIdx + 1);
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const runId = newOfflineId('offline_r');
    const assistantId = newOfflineId('offline_m');
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      runId,
      replyToMessageId: targetUserMsg.id,
      events: [],
      approval: null,
      clarification: null,
      status: 'streaming',
      streaming: true,
      persisted: true,
      historical: false,
      createdAt: nowIso,
      startedAtMs: nowMs,
    };

    const sessionId = session.id;
    const desktop = desktopScope(localAllowed, targetUserMsg.localMcpIds);
    const historyForRequest = buildOfflineContextMessages(baseMsgs);

    chat.setToast('');
    updateOfflineSessions((prev) => prev.map((s) => (
      s.id === sessionId
        ? { ...s, updated_at: nowIso, messages: [...baseMsgs, assistantMsg] }
        : s
    )));

    const abortController = new AbortController();
    offlineAbortRef.current = abortController;
    setOfflineSending(true);

    await runOfflineStreamLoop({
      sessionId,
      assistantId,
      targetModel,
      initialMessages: historyForRequest,
      desktop,
      nowMs,
      abortController,
    });
  }, [offlineSending, offlineCurrentId, offlineSessions, selectedCustomModel, customModels, chat, localAllowed, updateOfflineSessions, runOfflineStreamLoop]);

  const handleSend = useCallback((serialized?: string) => {
    const rawText = (typeof serialized === 'string' ? serialized : composer).trim();
    if (offline) {
      const slash = selectedSlash;
      const matchedSkill = slash && slash !== '/compact'
        ? loadCustomSkills().find((s) => s.enabled && s.command === slash)
        : undefined;
      const expandedRaw = matchedSkill ? expandSkillTemplate(matchedSkill.template, rawText) : rawText;
      if (slash === '/compact' || rawText === '/compact') {
        setComposer('');
        setSelectedSlash('');
        setSelectedMcpKeys([]);
        setAttachedPaths([]);
        void handleOfflineCompact();
        return;
      }
      if (!expandedRaw) return;
      const localMcpIds = selectedMcpKeys
        .filter((k) => k.startsWith('local:'))
        .map((k) => k.slice('local:'.length));
      const desktop = desktopScope(localAllowed, localMcpIds);
      setComposer('');
      setSelectedSlash('');
      setSelectedMcpKeys([]);
      setAttachedPaths([]);
      void handleOfflineSend(expandedRaw, desktop, localMcpIds);
      return;
    }
    const slash = selectedSlash;
    const matchedSkill = slash && slash !== '/compact'
      ? loadCustomSkills().find((s) => s.enabled && s.command === slash)
      : undefined;
    const expandedRaw = matchedSkill ? expandSkillTemplate(matchedSkill.template, rawText) : rawText;
    if (!expandedRaw && !slash) return;
    if (slash === '/compact' || rawText === '/compact') {
      setComposer('');
      setSelectedSlash('');
      setSelectedMcpKeys([]);
      setAttachedPaths([]);
      if (!chat.currentSessionId) {
        chat.setToast('当前还没有可压缩的会话消息');
        return;
      }
      void chat.sendAction({
        type: 'compact',
        payload: effectiveModelId ? { model_id: effectiveModelId } : {},
      }).then(() => {
        if (chat.currentSessionId) void chat.refreshMessages(chat.currentSessionId, { reconnect: false });
      }).catch((err: unknown) => {
        chat.setToast(`上下文压缩失败：${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    const localMcpIds = selectedMcpKeys
      .filter((k) => k.startsWith('local:'))
      .map((k) => k.slice('local:'.length));
    const remoteMcpIds = selectedMcpKeys
      .filter((k) => k.startsWith('remote:'))
      .map((k) => k.slice('remote:'.length));
    // 传入 serialized 时，文件/文件夹路径与 @MCP 已按光标顺序序列化到 rawText 中，避免重复前置拼接
    const withPaths = typeof serialized === 'string'
      ? expandedRaw
      : (attachedPaths.length > 0
        ? `${attachedPaths.map((p) => `[${p.kind === 'file' ? '文件' : '文件夹'}] ${p.path}`).join('\n')}\n${expandedRaw}`
        : expandedRaw);
    const mentionPrefix = mcpMentionItems
      .filter((item) => selectedMcpKeys.includes(item.key))
      .map((item) => `@${item.name}`)
      .filter((tag) => !withPaths.includes(tag))
      .join(' ');
    const text = mentionPrefix ? `${mentionPrefix} ${withPaths}` : withPaths;
    const desktop = desktopScope(localAllowed, localMcpIds);

    // 发送前预估本轮输入 Token（当前有效历史 + 正文 + 本轮上报的工具清单），超限直接拦截提醒
    const maxInputTokens = selectedCustomModel?.max_input_tokens && selectedCustomModel.max_input_tokens > 0
      ? selectedCustomModel.max_input_tokens
      : 128000;
    const lastCompactIdx = [...chat.messages].map((m) => m.kind).lastIndexOf('compact_summary');
    const activeHistory = lastCompactIdx >= 0 ? chat.messages.slice(lastCompactIdx) : chat.messages;
    const historyTokens = activeHistory.reduce((sum, m) => sum + estimateInputTokens(m.content || ''), 0);
    const messageTokens = estimateInputTokens(text);
    const toolsTokens = desktop?.manifest ? estimateInputTokens(JSON.stringify(desktop.manifest)) : 0;
    const totalEstimated = historyTokens + messageTokens + toolsTokens;
    if (totalEstimated > maxInputTokens) {
      chat.setToast(
        `预计输入 ${totalEstimated.toLocaleString('zh-CN')} Tokens，已超过当前模型上限 ${maxInputTokens.toLocaleString('zh-CN')} Tokens（历史 ${historyTokens.toLocaleString('zh-CN')} + 消息 ${messageTokens.toLocaleString('zh-CN')} + 工具 ${toolsTokens.toLocaleString('zh-CN')}），请先执行 /compact 或关闭部分工具。`,
      );
      return;
    }

    setComposer('');
    setSelectedSlash('');
    setSelectedMcpKeys([]);
    setAttachedPaths([]);
    if (isGenerating && prefs.sendMode === 'queue') {
      setQueuesBySession((prev) => ({
        ...prev,
        [queueKey]: [...(prev[queueKey] ?? EMPTY_QUEUE), { text, desktop, ...(remoteMcpIds.length > 0 ? { remoteMcpIds } : {}) }],
      }));
      return;
    }
    const extensions = remoteMcpIds.length > 0 ? { remote_mcp_ids: remoteMcpIds } : undefined;
    void chat.send(text, responseMode, effectiveModelId, effectiveThinking, effectiveEffort, desktop, extensions);
  }, [attachedPaths, chat, composer, localAllowed, effectiveEffort, effectiveModelId, effectiveThinking, handleOfflineCompact, handleOfflineSend, isGenerating, mcpMentionItems, offline, prefs.sendMode, queueKey, responseMode, selectedCustomModel, selectedMcpKeys, selectedSlash]);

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
    const extensions = next.remoteMcpIds && next.remoteMcpIds.length > 0 ? { remote_mcp_ids: next.remoteMcpIds } : undefined;
    void chat.send(next.text, responseMode, effectiveModelId, effectiveThinking, effectiveEffort, next.desktop, extensions);
  }, [token, isGenerating, queueKey, queuedMessages, chat, responseMode]);

  const handleLogout = useCallback(async () => {
    setQueuesBySession({});
    offlineAbortRef.current?.abort();
    offlineAbortRef.current = null;
    setOfflineSending(false);
    chat.abortAllStreams();
    chat.clearAll();
    await auth.logout();
  }, [auth, chat]);

  const shellClass = [
    'ihub-shell',
    sidebarCollapsed ? 'is-collapsed' : '',
    isDesktopHost() && browserOpen ? 'has-browser' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={shellClass}>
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
          sessions={activeSessions}
          currentSessionId={activeSessionId}
          unreadSessionIds={offline ? [] : chat.unreadSessionIds}
          onSelect={(id) => {
            setSidebarOpen(false);
            if (offline) {
              setOfflineCurrentId(id);
            } else {
              void chat.selectSession(id);
            }
          }}
          onDelete={(id) => {
            setQueuesBySession((prev) => {
              if (!(id in prev)) return prev;
              const { [id]: _, ...rest } = prev;
              return rest;
            });
            if (offline) {
              updateOfflineSessions((prev) => prev.filter((s) => s.id !== id));
              if (offlineCurrentId === id) setOfflineCurrentId('');
            } else {
              void chat.deleteSession(id);
            }
          }}
          onNew={() => {
            setSidebarOpen(false);
            if (offline) {
              handleOfflineCancel();
              setOfflineCurrentId('');
            } else {
              chat.newChat();
            }
          }}
          onLogout={() => setLogoutConfirmOpen(true)}
          onRefresh={() => {
            if (offline) setOfflineSessions(loadOfflineSessions());
            else void chat.refreshSessions();
          }}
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
          offline={offline}
        />
      </div>

      <main className="ihub-shell__main">
        {/* 桌面端无边框窗口：头部整条即拖拽区，按钮由 Tauri 拖拽脚本自动排除 */}
        <header
          className="flex h-14 shrink-0 items-center justify-between gap-3 bg-background/80 px-4 backdrop-blur"
          data-tauri-drag-region="deep"
        >
          <div className="flex min-w-0 items-center gap-2">
            {/* 移动端抽屉切换 */}
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => setSidebarOpen((v) => !v)}
              aria-label="切换会话列表"
            >
              {sidebarOpen ? <X /> : <Menu />}
            </Button>
            {/* 桌面端折叠后展开入口 */}
            {sidebarCollapsed && (
              <Tip label="展开侧边栏">
                <Button
                  variant="ghost"
                  size="icon"
                  className="hidden lg:inline-flex"
                  onClick={() => toggleSidebarCollapsed(false)}
                  aria-label="展开侧边栏"
                >
                  <PanelLeftOpen />
                </Button>
              </Tip>
            )}
            <span className="truncate text-sm font-medium">
              {offline
                ? (offlineCurrentSession?.title || '新会话')
                : (chat.currentSessionId ? `会话 ${chat.currentSessionId.slice(0, 12)}…` : '新会话')}
            </span>
            <Badge variant={statusBadge.variant} className="text-[10px]">
              {statusBadge.label}
            </Badge>
            {sessionStats && (
              <Tip label={`当前会话累计：输入 ${sessionStats.input.toLocaleString()} / 输出 ${sessionStats.output.toLocaleString()} Tokens${sessionStats.cached > 0 ? ` / 缓存 ${sessionStats.cached.toLocaleString()}` : ''}`}>
                <span
                  className="hidden items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2.5 py-0.5 text-[11px] tabular-nums text-muted-foreground sm:inline-flex"
                >
                  <span>{sessionStats.total.toLocaleString()} tok</span>
                  {sessionStats.cacheRate !== null && (
                    <span className="text-primary">缓存 {sessionStats.cacheRate.toFixed(0)}%</span>
                  )}
                </span>
              </Tip>
            )}
          </div>
          {isDesktopHost() && (
            <Tip label={browserOpen ? '收起内置浏览器' : '打开内置浏览器'}>
              <Button
                variant={browserOpen ? 'secondary' : 'ghost'}
                size="icon"
                className="shrink-0"
                onClick={() => setBrowserOpen((prev) => !prev)}
                aria-label={browserOpen ? '收起内置浏览器' : '打开内置浏览器'}
              >
                <Globe className="size-4" />
              </Button>
            </Tip>
          )}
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
          messages={activeMessages}
          currentSessionId={activeSessionId}
          client={client}
          scope={scope}
          autoApproveDesktop={localAllowed && desktopAccess.activeMode === 'full_access'}
          hasMore={offline ? false : chat.hasMoreMessages}
          loadingMore={offline ? false : chat.loadingMore}
          onLoadMore={() => {
            if (!offline) void chat.loadMoreMessages();
          }}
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
            if (!offline && chat.currentSessionId) void chat.refreshMessages(chat.currentSessionId, { reconnect: false });
          }}
          onCancel={(runId) => {
            if (offline) handleOfflineCancel();
            else void chat.cancelRun(runId);
          }}
          onRegenerate={(replyToMessageId) => {
            if (offline) void handleOfflineRegenerate(replyToMessageId);
            else void chat.regenerate(replyToMessageId, desktopScope(localAllowed));
          }}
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
          onCallbackError={(err, ctx) => {
            chat.setToast(`${ctx?.label || '操作'}失败：${err instanceof Error ? err.message : String(err)}`);
          }}
        />

        <Composer
          value={composer}
          onChange={setComposer}
          onSend={handleSend}
          disabled={!offline && !token}
          busy={isGenerating}
          queuedMessages={queuedMessages.map((item) => item.text)}
          onRemoveQueued={handleRemoveQueued}
          sendShortcut={prefs.sendShortcut}
          sendMode={prefs.sendMode}
          localAllowed={localAllowed}
          modelOptions={modelOptions}
          selectedModelId={selectedModelId}
          thinkingLevel={activeThinkingLevel}
          onChangeModel={handleChangeModel}
          mcpItems={mcpMentionItems}
          selectedMcpKeys={selectedMcpKeys}
          onChangeSelectedMcpKeys={setSelectedMcpKeys}
          selectedSlash={selectedSlash}
          onChangeSelectedSlash={setSelectedSlash}
          attachedPaths={attachedPaths}
          onChangeAttachedPaths={setAttachedPaths}
          centered={!activeSessionId}
        />
      </main>

      {isDesktopHost() && browserOpen && (
        <BrowserPanel
          url={browserUrl}
          obscured={settingsOpen}
          onUrlChange={setBrowserUrl}
          onClose={() => {
            setBrowserOpen(false);
            setBrowserUrl('');
          }}
        />
      )}

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        user={activeUser}
        prefs={prefs}
        onChangePrefs={handleChangePrefs}
        onUserUpdated={(u) => setUserOverride(u)}
        offline={offline}
      />

      <ConfirmDialog
        open={logoutConfirmOpen}
        title={offline ? '退出离线模式' : '退出登录'}
        description={offline
          ? '确定要退出离线模式并返回登录界面吗？'
          : '确定要退出当前账号吗？退出后将清除本机内存中的会话与授权状态。'}
        confirmText={offline ? '返回登录' : '退出登录'}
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
