import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, assertOk, newId } from '@/lib/api/client';
import { ChatClient, isTerminalEvent, normalizeStreamEvent, progressNeedsReconnect } from '@/lib/stream/client';
import { extractPayload, listProgressForSession, loadProgress } from '@/lib/stream/progress';
import { reconcilePendingResults, type ChatClientLike } from '@/lib/interaction/events';
import {
  assistantFromSyncData,
  assistantPlaceholder,
  isDesktopToolEvent,
  mergeLocalTimings,
  normalizeInteractiveEvents,
  normalizeMessages,
  parseToolSteps,
  parseUsage,
} from '@/lib/messages';
import {
  bindChildRun,
  bindLocalRootRun,
  clearAutoExecution,
  invalidateRun,
  isLocalRun,
  scheduleAutoExecution,
  type AutoAccessSnapshot,
  type AutoExecutionDeps,
  type AutoExecutionPhase,
  type AutoExecutionRequest,
} from '@/desktop/autoExecution';
import type { DesktopRegistryTool, DesktopRisk, DesktopScope } from '@/desktop/tools';
import type {
  ChatMessage,
  ClientEventState,
  InteractiveEvent,
  ResponseMode,
  Scope,
  SessionSummary,
  StreamState,
} from '@/lib/types';
import { readJson, writeJson } from '@/lib/storage';
import {
  applyUnreadBumps, clearUnread, loadUnread, markUnread, saveUnread, type UnreadMap,
} from '@/lib/unread';

const ACTIVE_RUN_KEY = 'ihub_active_runs';

interface ActiveRun {
  runId: string;
  sessionId: string;
  messageId: string;
  updatedAt: number;
}

function safeReadActiveRuns(): ActiveRun[] {
  return readJson<ActiveRun[]>(ACTIVE_RUN_KEY, []);
}

function safeWriteActiveRuns(list: ActiveRun[]) {
  writeJson(ACTIVE_RUN_KEY, list);
}

export interface DesktopAccessView {
  /** 账号桌面工具权限齐全且运行在桌面宿主。 */
  authorized: boolean;
  mode: string;
  /** 当前有效执行目录（完全访问取原生默认目录，受限模式取已选工作区）。 */
  workspace: string;
  fullAccess: boolean;
  enabledTools: string[];
  registry: DesktopRegistryTool[];
}

export interface DesktopAutoRuntime {
  current: () => AutoAccessSnapshot;
  isToolEnabled: (name: string) => boolean;
  registryRisk: (name: string) => DesktopRisk | undefined;
}

/** 从界面内存状态构造自动执行依赖读取器；不持久化授权、模式或轮次绑定。 */
export function createDesktopAutoRuntime(source: () => DesktopAccessView): DesktopAutoRuntime {
  return {
    current: () => {
      const view = source();
      return {
        authorized: Boolean(view.authorized),
        mode: view.mode || '',
        workspace: view.workspace || '',
        fullAccess: Boolean(view.fullAccess),
      };
    },
    isToolEnabled: (name) => {
      if (!name) return false;
      const view = source();
      if (!Array.isArray(view.enabledTools) || !view.enabledTools.includes(name)) return false;
      const tool = view.registry.find((item) => item.name === name);
      return Boolean(tool && tool.supported_modes.includes(view.mode));
    },
    registryRisk: (name) => {
      if (!name) return undefined;
      return source().registry.find((item) => item.name === name)?.risk;
    },
  };
}

export interface DesktopAccessSnapshotState {
  authorized: boolean;
  mode: string;
  workspace: string;
  fullAccess: boolean;
}

/** 本机主动发起的根轮次（仅内存）：用于权限变化时批量使运行中轮次失效。 */
const localRootRuns = new Set<string>();

function scopeKeyOf(scope: Scope): string {
  return `${scope?.userKey || 'anon'}`;
}

/** 绑定本机主动发起的根轮次；冻结模式与目录取发送时刻的桌面权限快照。 */
export function bindLocalDesktopRun(
  desktop: Pick<DesktopScope, 'mode' | 'workspace'> | undefined,
  runId: string,
  sessionId: string,
  scopeKey: string,
): boolean {
  const id = runId || '';
  if (!id || !desktop || !desktop.mode || !desktop.workspace || !desktop.workspace.trim()) return false;
  bindLocalRootRun({
    runId: id,
    sessionId: sessionId || '',
    scopeKey: scopeKey || '',
    frozenMode: desktop.mode,
    frozenWorkspace: desktop.workspace,
  });
  localRootRuns.add(id);
  return true;
}

/** 绑定带 parent_run_id 的续推轮次；仅能追溯到本机根轮次时才可自动执行。 */
export function bindDesktopChildRun(childRunId: string, parentRunId: string): boolean {
  const child = childRunId || '';
  const parent = parentRunId || '';
  if (!child || !parent || child === parent) return false;
  if (isLocalRun(child)) return true;
  return bindChildRun(child, parent);
}

/** 使本机已绑定的根轮次（及其续推）失效；续推沿 parent_run_id 链路继承失效状态。 */
export function invalidateLocalRuns(reason: string): void {
  for (const runId of Array.from(localRootRuns)) {
    invalidateRun(runId, reason || '轮次已失效');
  }
}

/** 清理全部内存授权、轮次绑定与状态（退出登录/切换账号/撤销授权）。 */
export function clearDesktopAutoExecution(): void {
  localRootRuns.clear();
  clearAutoExecution();
}

/** 权限模式、完全访问许可、账号授权或工作目录变化时联动失效。 */
export function applyDesktopAccessChange(
  prev: DesktopAccessSnapshotState | null,
  next: DesktopAccessSnapshotState,
): void {
  if (!prev) return;
  if (prev.authorized && !next.authorized) {
    clearDesktopAutoExecution();
    return;
  }
  if (!prev.authorized || !next.authorized) return;
  if (prev.fullAccess && !next.fullAccess) {
    clearDesktopAutoExecution();
    return;
  }
  if (prev.mode && next.mode && prev.mode !== next.mode) {
    invalidateLocalRuns(
      prev.mode === 'full_access' && next.mode !== 'full_access' ? '已退出完全访问' : '权限模式已切换',
    );
  }
  if (prev.workspace !== next.workspace) {
    invalidateLocalRuns('工作目录已变更');
  }
}

function payloadString(payload: Record<string, unknown> | undefined, name: string): string {
  if (!payload) return '';
  const target = name.replace(/_/g, '').toLowerCase();
  for (const [key, value] of Object.entries(payload)) {
    if (key.replace(/_/g, '').toLowerCase() === target && typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return '';
}

/** 由桌面工具事件构造自动执行请求；冻结模式/目录取 DM 下发事件的冻结值，再由状态机比对本机绑定。 */
export function buildDesktopAutoRequest(args: {
  runId: string;
  parentRunId?: string;
  event: InteractiveEvent;
  persisted: boolean;
  live: boolean;
}): AutoExecutionRequest | null {
  const runId = args.runId || '';
  const event = args.event;
  const eventId = event?.eventId || '';
  if (!runId || !eventId) return null;
  const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload
    : {};
  return {
    runId,
    parentRunId: event.parentRunId || args.parentRunId || undefined,
    eventId,
    payload,
    frozenMode: payloadString(payload, 'permission_mode') || payloadString(payload, 'mode'),
    frozenWorkspace: payloadString(payload, 'workspace'),
    persisted: args.persisted === true,
    live: args.live === true,
  };
}

export interface DesktopAutoEventResult {
  eventId: string;
  phase: AutoExecutionPhase;
  reason?: string;
}

/**
 * 对本批桌面工具事件调度自动执行：
 * - live 仅在实时来源且轮次可追溯到本机根轮次（或续推）时为 true；
 * - persisted 由调用方取自流事件外封包标记（DM 落库确认）；
 * - 非桌面事件与缺失标识事件不调度；审批/拒绝等人工分支由状态机拒绝自动执行。
 */
export function scheduleDesktopAutoEvents(args: {
  client: ChatClientLike;
  scope: Scope;
  sessionId?: string;
  runtime: DesktopAutoRuntime;
  runId: string;
  parentRunId?: string;
  events: InteractiveEvent[];
  persisted: boolean;
  live: boolean;
}): Promise<DesktopAutoEventResult[]> {
  const runId = args.runId || '';
  if (!runId) return Promise.resolve([]);
  const desktopEvents = (args.events || []).filter((event) => isDesktopToolEvent(event));
  if (desktopEvents.length === 0) return Promise.resolve([]);
  const live = args.live === true && isLocalRun(runId);
  const deps: AutoExecutionDeps = {
    client: args.client,
    scope: args.scope,
    sessionId: args.sessionId,
    current: () => args.runtime.current(),
    isToolEnabled: (name) => args.runtime.isToolEnabled(name),
    registryRisk: (name) => args.runtime.registryRisk(name),
  };
  const pending: Array<Promise<DesktopAutoEventResult>> = [];
  for (const event of desktopEvents) {
    const req = buildDesktopAutoRequest({
      runId,
      parentRunId: args.parentRunId,
      event,
      persisted: args.persisted,
      live,
    });
    if (!req) continue;
    pending.push(
      scheduleAutoExecution(req, deps)
        .then((result) => ({
          eventId: req.eventId,
          phase: result.phase,
          ...(result.reason ? { reason: result.reason } : {}),
        }))
        .catch((err: unknown) => ({
          eventId: req.eventId,
          phase: 'failed' as const,
          reason: err instanceof Error ? err.message : String(err),
        })),
    );
  }
  return Promise.all(pending);
}

/**
 * 聊天工作区：会话、消息、流式订阅与交互动作。
 *
 * 状态归属遵循平台红线：
 * - 消息与流式订阅状态只在本 hook 内维护；
 * - 可操作卡片（审批/追问/前端事件）必须等 DM persisted 确认才解锁；
 * - 断线按 (run_id, seq) 幂等续传，多端并发不会重复执行。
 */
function readSessionIdFromUrl(): string {
  if (typeof window === 'undefined') return '';
  return (new URLSearchParams(window.location.search).get('sessionId') || '').trim();
}

function syncSessionIdToUrl(sessionId: string): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  const next = sessionId.trim();
  if (next) {
    url.searchParams.set('sessionId', next);
  } else {
    url.searchParams.delete('sessionId');
  }
  const target = `${url.pathname}${url.search}${url.hash}`;
  if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history.replaceState(window.history.state, '', target);
  }
}

export function useChatWorkspace(client: ChatClient, scope: Scope, desktopRuntime?: DesktopAutoRuntime) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pendingStates, setPendingStates] = useState<Record<string, string>>({});
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const [banner, setBanner] = useState('');
  const [toast, setToast] = useState('');
  const [sending, setSending] = useState(false);
  const [refreshingSessions, setRefreshingSessions] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const nextBeforeRef = useRef('');

  const currentSessionRef = useRef('');
  const activeRunsRef = useRef(new Map<string, AbortController>());
  const foregroundRunsRef = useRef(new Map<string, Set<string>>());
  const sessionStreamRef = useRef<{ sessionId: string; ctrl: AbortController; open: boolean; live: boolean } | null>(null);
  const userStreamRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const sessionsSeqRef = useRef(0);
  const sendingRef = useRef(false);
  // scope（用户身份）在异步回调中可能随登录态变化，用 ref 读取最新值。
  const scopeRef = useRef(scope);
  const desktopRuntimeRef = useRef<DesktopAutoRuntime | undefined>(desktopRuntime);
  desktopRuntimeRef.current = desktopRuntime;
  const desktopAccessSnapshotRef = useRef<DesktopAccessSnapshotState | null>(null);

  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

  // 账号切换：旧登录上下文的自动执行授权全部失效，不从旧轮次重建。
  const scopeKeyValue = scopeKeyOf(scope);
  const previousScopeKeyRef = useRef(scopeKeyValue);
  useEffect(() => {
    if (previousScopeKeyRef.current === scopeKeyValue) return;
    previousScopeKeyRef.current = scopeKeyValue;
    clearDesktopAutoExecution();
  }, [scopeKeyValue]);

  // 原生权限模式、完全访问许可、账号授权或有效目录变化时联动失效。
  useEffect(() => {
    const runtime = desktopRuntimeRef.current;
    if (!runtime) return;
    const snapshot = runtime.current();
    const next: DesktopAccessSnapshotState = {
      authorized: snapshot.authorized === true,
      mode: snapshot.mode || '',
      workspace: snapshot.workspace || '',
      fullAccess: snapshot.fullAccess === true,
    };
    const prev = desktopAccessSnapshotRef.current;
    desktopAccessSnapshotRef.current = next;
    applyDesktopAccessChange(prev, next);
  });

  // 后台任务不再弹通知：未读会话只打红点并顶到「最近活跃」最前，标记按用户持久化到本机。
  const [unread, setUnread] = useState<UnreadMap>(() => loadUnread(scope));
  const unreadRef = useRef<UnreadMap>(unread);

  const commitUnread = useCallback((next: UnreadMap) => {
    unreadRef.current = next;
    setUnread(next);
    saveUnread(scopeRef.current, next);
  }, []);

  useEffect(() => {
    const next = loadUnread({ userKey: scope.userKey });
    unreadRef.current = next;
    setUnread(next);
  }, [scope.userKey]);

  // 打开会话即视为已读。
  useEffect(() => {
    if (!currentSessionId) return;
    const next = clearUnread(unreadRef.current, currentSessionId);
    if (next !== unreadRef.current) commitUnread(next);
  }, [currentSessionId, commitUnread]);

  useEffect(() => {
    currentSessionRef.current = currentSessionId;
  }, [currentSessionId]);

  const abortActiveRuns = useCallback(() => {
    for (const ctrl of activeRunsRef.current.values()) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    activeRunsRef.current.clear();
    setStreamState('idle');
  }, []);

  const abortAllStreams = useCallback(() => {
    abortActiveRuns();
    foregroundRunsRef.current.clear();
    // 全部流中止意味着退出当前登录上下文/卸载/重启：立即清理内存自动执行授权。
    clearDesktopAutoExecution();
    if (sessionStreamRef.current) {
      try { sessionStreamRef.current.ctrl.abort(); } catch { /* ignore */ }
      sessionStreamRef.current = null;
    }
    if (userStreamRef.current) {
      try { userStreamRef.current.abort(); } catch { /* ignore */ }
      userStreamRef.current = null;
    }
  }, [abortActiveRuns]);

  const removeActiveRun = useCallback((runId: string) => {
    activeRunsRef.current.delete(runId);
    safeWriteActiveRuns(safeReadActiveRuns().filter((r) => r.runId !== runId));
  }, []);

  const addForegroundRun = useCallback((sessionId: string, runId: string) => {
    if (!sessionId || !runId) return;
    const map = foregroundRunsRef.current;
    const set = map.get(sessionId) || new Set<string>();
    set.add(runId);
    map.set(sessionId, set);
  }, []);

  const removeForegroundRun = useCallback((sessionId: string, runId: string) => {
    if (!runId) return;
    const map = foregroundRunsRef.current;
    if (sessionId) {
      const set = map.get(sessionId);
      if (!set) return;
      set.delete(runId);
      if (set.size === 0) map.delete(sessionId);
      return;
    }
    for (const [key, set] of Array.from(map.entries())) {
      set.delete(runId);
      if (set.size === 0) map.delete(key);
    }
  }, []);

  /** 对一批桌面工具事件构造请求并交给自动执行状态机（非桌面事件在内部忽略）。 */
  const dispatchDesktopEvents = useCallback((params: {
    sessionId?: string;
    runId: string;
    parentRunId?: string;
    events: InteractiveEvent[];
    persisted: boolean;
    live: boolean;
  }) => {
    const runtime = desktopRuntimeRef.current;
    if (!runtime || !params.runId || !params.events?.length) return;
    void scheduleDesktopAutoEvents({
      client: client as unknown as ChatClientLike,
      scope: { ...scopeRef.current },
      sessionId: params.sessionId || undefined,
      runtime,
      runId: params.runId,
      parentRunId: params.parentRunId || undefined,
      events: params.events,
      persisted: params.persisted,
      live: params.live,
    });
  }, [client]);

  const refreshSessions = useCallback(async (): Promise<SessionSummary[]> => {
    const seq = ++sessionsSeqRef.current;
    setRefreshingSessions(true);
    try {
      const list = await client.fetchSessions();
      const sorted = [...applyUnreadBumps(list || [], unreadRef.current)].sort((a, b) => {
        const ta = Date.parse(String(a.updated_at || a.created_at || '')) || 0;
        const tb = Date.parse(String(b.updated_at || b.created_at || '')) || 0;
        return tb - ta;
      });
      if (seq !== sessionsSeqRef.current) return sorted;
      setSessions(sorted);
      return sorted;
    } catch (err) {
      if (seq !== sessionsSeqRef.current) return [];
      if (!(err instanceof ApiError && err.code === 11001)) {
        setToast(`加载会话失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return [];
    } finally {
      if (seq === sessionsSeqRef.current) setRefreshingSessions(false);
    }
  }, [client]);

  /** 处理单个流式事件：增量拼接、最终包落定、persisted 解锁与桌面工具自动执行派发。 */
  const handleStreamEvent = useCallback((sessionId: string, runId: string, fallbackMessageId: string, ev: ReturnType<typeof normalizeStreamEvent>, options: { live?: boolean } = {}) => {
    if (sessionId && sessionId !== currentSessionRef.current) return;
    const streamPayload = ev.payload || {};
    const eventParentRunId = ev.parentRunId || String(streamPayload.parent_run_id || streamPayload.parentRunId || '');
    if (runId && eventParentRunId) bindDesktopChildRun(runId, eventParentRunId);
    setMessages((prev) => {
      let idx = prev.findIndex((m) => m.runId === runId && m.role === 'assistant');
      if (idx < 0 && ev.messageId) idx = prev.findIndex((m) => m.id === ev.messageId);
      if (idx < 0 && fallbackMessageId) idx = prev.findIndex((m) => m.id === fallbackMessageId);
      if (idx < 0) {
        // 新流式消息（例如重连或历史未落库）
        const placeholderMsg: ChatMessage = {
          id: ev.messageId || fallbackMessageId || newId(),
          role: 'assistant',
          content: '',
          runId,
          parentRunId: eventParentRunId,
          replyToMessageId: '',
          events: [],
          approval: null,
          clarification: null,
          status: '',
          streaming: true,
          persisted: false,
          historical: false,
          createdAt: new Date().toISOString(),
        };
        prev = [...prev, placeholderMsg];
        idx = prev.length - 1;
      }
      const m = { ...prev[idx] };
      const p = streamPayload;

      if (ev.type === 'persisted') {
        // DM 事务落库确认：解锁审批/追问/前端事件与卡片尺寸
        m.persisted = true;
        if (m.approval) {
          m.approval = {
            ...m.approval,
            persisted: true,
            actionable: true,
            state: m.approval.state === 'waiting_confirm' ? 'pending' : m.approval.state,
          };
        }
        if (m.clarification) m.clarification = { ...m.clarification, persisted: true, actionable: true };
        m.events = (m.events || []).map((e) => ({ ...e, persisted: true, actionable: true }));
        m.streaming = false;
      } else if (ev.phase === 'delta') {
        const toolName = typeof p.name === 'string' ? p.name.trim() : '';
        const toolStatus = p.status === 'started' || p.status === 'completed' ? p.status : '';
        if (toolName && toolStatus) {
          const kind = typeof p.kind === 'string' ? p.kind : 'builtin';
          const steps = [...(m.toolSteps || [])];
          if (toolStatus === 'started') {
            steps.push({ name: toolName, kind, status: 'started' });
          } else {
            let matched = false;
            for (let i = steps.length - 1; i >= 0; i -= 1) {
              if (steps[i].name === toolName && steps[i].status === 'started') {
                steps[i] = { ...steps[i], status: 'completed' };
                matched = true;
                break;
              }
            }
            if (!matched) {
              steps.push({ name: toolName, kind, status: 'completed' });
            }
          }
          m.toolSteps = steps;
          m.streaming = true;
        } else {
          const delta = p.delta ?? p.text ?? p.content ?? '';
          if (delta) {
            if (m.startedAtMs && m.firstTokenMs === undefined) {
              m.firstTokenMs = Math.max(0, Date.now() - m.startedAtMs);
            }
            m.content = (m.content || '') + String(delta);
          }
          m.streaming = true;
          m.status = String(p.status || 'streaming');
        }
      } else if (ev.phase === 'final') {
        const reply = p.reply ?? (p.output as Record<string, unknown>)?.reply ?? '';
        const fallbackText = (p.output as Record<string, unknown>)?.text ?? '';
        if (reply) m.content = String(reply);
        else if (fallbackText) m.content = String(fallbackText);
        if (m.startedAtMs) {
          const elapsed = Math.max(0, Date.now() - m.startedAtMs);
          if (m.firstTokenMs === undefined && (reply || fallbackText)) {
            m.firstTokenMs = elapsed;
          }
          if (m.durationMs === undefined) {
            m.durationMs = elapsed;
          }
        }
        m.status = String(p.status || m.status || 'success');
        m.streaming = false;
        const trace = parseToolSteps((p.output as Record<string, unknown> | undefined)?.execution_trace ?? p.execution_trace);
        m.toolSteps = trace ?? m.toolSteps?.map((step) =>
          step.status === 'started' ? { ...step, status: 'interrupted' } : step,
        );
        const finalUsage = parseUsage(p.usage ?? (p.output as Record<string, unknown> | undefined)?.usage);
        if (finalUsage) m.usage = finalUsage;
        if (p.error) m.error = String(p.error);

        const bundle = (p.approval as Record<string, unknown>) || null;
        const approvalId = p.approval_id || bundle?.approval_id;
        if (approvalId) {
          m.approval = {
            approvalId: String(approvalId),
            bundle: bundle || {},
            argsHash: String(bundle?.args_hash || p.args_hash || ''),
            toolOrIntent: String(bundle?.tool_or_intent || ''),
            actionSnapshot: bundle?.action_snapshot as Record<string, unknown> | undefined,
            persisted: false,
            actionable: false,
            state: 'waiting_confirm',
          };
          m.streaming = false;
        }

        const askId = p.ask_id || (p.clarification as Record<string, unknown>)?.ask_id;
        if (askId) {
          const cl = (p.clarification as Record<string, unknown>) || {};
          m.clarification = {
            askId: String(askId),
            missingSlots: (cl.missing_slots as string[]) || (p.missing_slots as string[]) || [],
            prompt: typeof reply === 'string' ? reply : '',
            persisted: false,
            actionable: false,
            state: 'pending',
          };
          m.streaming = false;
        }

        // A replayed final predates the callback status returned by DM.
        if (!(m.historical && m.events?.length) && Array.isArray(p.interactive_events) && p.interactive_events.length > 0) {
          m.events = (p.interactive_events as Array<Record<string, unknown>>).map((e) => ({
            eventId: String(e.event_id || e.id || ''),
            type: String(e.type || 'event'),
            blocking: Boolean(e.blocking),
            status: 'pending',
            payload: e,
            persisted: m.persisted,
            actionable: m.persisted,
          }));
        }
        // 普通最终包到此完成；可操作最终包等待紧随其后的 persisted 确认事件解锁
      }

      const next = [...prev];
      next[idx] = m;
      return next;
    });

    if (isTerminalEvent(ev)) removeForegroundRun(sessionId, runId);

    if (ev.phase === 'final') {
      const status = String(streamPayload.status || '').toLowerCase();
      if (status === 'canceled' || status === 'cancelled') {
        invalidateRun(runId, '轮次已取消');
      }
      const rawEvents = Array.isArray(streamPayload.interactive_events) ? streamPayload.interactive_events : [];
      if (rawEvents.length > 0) {
        const persisted = ev.persisted === true;
        const normalized = normalizeInteractiveEvents(rawEvents, {
          runId,
          parentRunId: eventParentRunId,
          persisted,
          actionable: persisted,
        });
        dispatchDesktopEvents({
          sessionId,
          runId,
          parentRunId: eventParentRunId,
          events: normalized,
          persisted,
          live: options.live === true,
        });
      }
    }
  }, [dispatchDesktopEvents, removeForegroundRun]);

  const stopSessionStream = useCallback(() => {
    const cur = sessionStreamRef.current;
    if (cur) {
      try { cur.ctrl.abort(); } catch { /* ignore */ }
      sessionStreamRef.current = null;
    }
  }, []);

  const ensureSessionStream = useCallback((sessionId: string) => {
    if (!sessionId) {
      stopSessionStream();
      return;
    }
    const existing = sessionStreamRef.current;
    if (existing && existing.sessionId === sessionId && !existing.ctrl.signal.aborted) {
      return;
    }
    stopSessionStream();
    const ctrl = new AbortController();
    const entry = { sessionId, ctrl, open: false, live: true };
    sessionStreamRef.current = entry;
    client.connectSession({
      sessionId,
      signal: ctrl.signal,
      onStatus: (st) => {
        if (sessionStreamRef.current !== entry) return;
        if (st.state === 'open') {
          entry.open = true;
        } else if (st.state === 'reconnecting' || (st.state === 'connecting' && entry.open)) {
          // 重连后的补发/回放不视为本机实时来源，禁止触发自动执行。
          entry.open = false;
          entry.live = false;
        }
        if (st.state === 'reconnecting') setStreamState('reconnecting');
      },
      onEvent: (ev) => {
        if (sessionStreamRef.current !== entry || currentSessionRef.current !== sessionId) return;
        const p = extractPayload(ev);
        const runId = String(ev.runId || p.run_id || '');
        if (!runId) return;
        const messageId = String(p.message_id || '');
        handleStreamEvent(sessionId, runId, messageId, ev, { live: entry.live });
        if (isTerminalEvent(ev)) removeActiveRun(runId);
      },
    }).catch(() => {
      if (sessionStreamRef.current === entry) {
        entry.open = false;
        entry.live = false;
      }
    }).finally(() => {
      if (sessionStreamRef.current === entry) {
        sessionStreamRef.current = null;
      }
    });
  }, [client, handleStreamEvent, removeActiveRun, stopSessionStream]);

  /** 建立某 run 的流式订阅；已存在则跳过，避免重复连接。 */
  const startRunStream = useCallback((sessionId: string, runId: string, messageId: string, liveOrigin = true) => {
    if (!runId || !sessionId) return;
    if (sessionId !== currentSessionRef.current) return;
    if (activeRunsRef.current.has(runId)) return;
    const ctrl = new AbortController();
    activeRunsRef.current.set(runId, ctrl);
    const isCurrent = () => activeRunsRef.current.get(runId) === ctrl && currentSessionRef.current === sessionId;
    let connectionLive = liveOrigin;
    let connectedBefore = false;

    client.connectRun({
      sessionId,
      runId,
      signal: ctrl.signal,
      onEvent: (ev) => {
        if (!isCurrent()) return;
        handleStreamEvent(sessionId, runId, messageId, ev, { live: connectionLive });
        if (isTerminalEvent(ev)) removeActiveRun(runId);
      },
      onStatus: (st) => {
        if (!isCurrent()) return;
        if (st.state === 'connecting') {
          if (connectedBefore) connectionLive = false;
          connectedBefore = true;
        } else if (st.state === 'reconnecting') {
          // 重连后的补发/回放不视为本机实时来源，禁止触发自动执行。
          connectionLive = false;
          connectedBefore = true;
        }
        if (st.state === 'open' || st.state === 'connecting') setStreamState(st.state as StreamState);
        else if (st.state === 'reconnecting') setStreamState('reconnecting');
      },
    }).catch((err) => {
      if (!isCurrent()) return;
      const aborted = err instanceof Error && err.name === 'AbortError';
      if (!aborted && !(err instanceof ApiError && err.code === 11001)) {
        setToast(`流式连接中断：${err instanceof Error ? err.message : String(err)}`);
      }
    }).finally(() => {
      if (activeRunsRef.current.get(runId) === ctrl) {
        activeRunsRef.current.delete(runId);
        if (activeRunsRef.current.size === 0) setStreamState('idle');
      }
    });
  }, [client, handleStreamEvent, removeActiveRun]);

  /** 三态响应落地：streaming/background 建占位并订阅，sync 直接成消息。 */
  const handleDataResponse = useCallback((
    sessionId: string,
    data: Record<string, unknown>,
    replaceMessageId?: string,
  ) => {
    if (!data) return;
    const status = data.status;
    const dataRunId = String(data.run_id || data.runId || '');
    const dataParentRunId = String(data.parent_run_id || data.parentRunId || '');
    if (dataRunId && dataParentRunId) bindDesktopChildRun(dataRunId, dataParentRunId);
    const upsert = (prev: ChatMessage[], msg: ChatMessage, isSync = false) => {
      if (!replaceMessageId) return [...prev, msg];
      const idx = prev.findIndex((m) => m.id === replaceMessageId);
      if (idx < 0) return [...prev, msg];
      const startedAtMs = prev[idx].startedAtMs;
      const merged: ChatMessage = { ...msg };
      if (startedAtMs) {
        merged.startedAtMs = startedAtMs;
        if (isSync) {
          const elapsed = Math.max(0, Date.now() - startedAtMs);
          merged.firstTokenMs = elapsed;
          merged.durationMs = elapsed;
        }
      }
      // 服务端消息不带前端计时，覆盖时保留本地已测得的值
      if (merged.firstTokenMs === undefined && prev[idx].firstTokenMs !== undefined) {
        merged.firstTokenMs = prev[idx].firstTokenMs;
      }
      if (merged.durationMs === undefined && prev[idx].durationMs !== undefined) {
        merged.durationMs = prev[idx].durationMs;
      }
      const next = [...prev];
      next[idx] = merged;
      return next;
    };

    if (status === 'streaming' || status === 'background') {
      const msg = assistantPlaceholder(data);
      if (status === 'streaming' && dataRunId) addForegroundRun(sessionId, dataRunId);
      if (sessionId !== currentSessionRef.current) {
        // 已切换会话：不写当前会话消息；仅记录活动 run，回到原会话时再续传
        if (status === 'streaming' && data.run_id) {
          const active = safeReadActiveRuns().filter((r) => r.runId !== data.run_id);
          active.push({ runId: String(data.run_id), sessionId, messageId: msg.id, updatedAt: Date.now() });
          safeWriteActiveRuns(active);
        }
        return;
      }
      setMessages((prev) => upsert(prev, msg));
      if (status === 'streaming' && data.run_id) {
        const runId = String(data.run_id);
        const active = safeReadActiveRuns().filter((r) => r.runId !== runId);
        active.push({ runId, sessionId, messageId: msg.id, updatedAt: Date.now() });
        safeWriteActiveRuns(active);
        const ss = sessionStreamRef.current;
        if (ss && ss.sessionId === sessionId && ss.open) {
          // 方案 A：复用已建好的会话级常驻 SSE，省去每次发消息新开 GET /stream 的 RTT
          setStreamState('open');
        } else {
          ensureSessionStream(sessionId);
          startRunStream(sessionId, runId, msg.id);
        }
      }
      if (status === 'background' && sessionId === currentSessionRef.current) {
        setBanner('后台任务已受理，完成后会主动通知你（不占用前台会话）。');
      }
      return;
    }

    if (sessionId !== currentSessionRef.current) return;
    setMessages((prev) => upsert(prev, assistantFromSyncData(data), true));
  }, [addForegroundRun, ensureSessionStream, startRunStream]);

  /** 加载历史消息，并按本地进度恢复未完成的流式订阅。 */
  const refreshMessages = useCallback(async (sessionId: string, { reconnect = true }: { reconnect?: boolean } = {}): Promise<ChatMessage[]> => {
    if (!sessionId) return [];
    const seq = ++refreshSeqRef.current;
    const requestScope = { ...scopeRef.current };
    const isStale = () => seq !== refreshSeqRef.current || sessionId !== currentSessionRef.current;

    try {
      const page = typeof client.fetchMessagesPage === 'function'
        ? await client.fetchMessagesPage(sessionId, { limit: 100 })
        : { messages: await client.fetchMessages(sessionId), hasMore: false, nextBeforeId: '' };
      if (isStale()) return [];
      setHasMoreMessages(page.hasMore);
      nextBeforeRef.current = page.nextBeforeId;
      const normalized = normalizeMessages(page.messages);
      // 整体替换会丢掉前端本地的首字/完成耗时，按 message_id 合并回来
      setMessages((prev) => mergeLocalTimings(prev, normalized));

      // 历史加载/刷新/回放一律非实时来源：构造请求也只以 live=false 派发，绝不自动执行。
      for (const m of normalized) {
        const desktopEvents = (m.events || []).filter(isDesktopToolEvent);
        if (!m.runId || desktopEvents.length === 0) continue;
        dispatchDesktopEvents({
          sessionId,
          runId: m.runId,
          parentRunId: m.parentRunId || '',
          events: desktopEvents,
          persisted: desktopEvents.every((e) => e.persisted === true),
          live: false,
        });
      }

      // 恢复丢回执结果：先核对历史最新状态再补报
      void reconcilePendingResults(client, {
        scope: requestScope,
        sessionId,
        onState: (s) => {
          if (isStale()) return;
          setPendingStates((prev) => ({ ...prev, [s.eventId]: s.state }));
          if (s.state === 'succeeded') {
            setMessages((prev) => prev.map((m) => ({
              ...m,
              events: (m.events || []).map((e) => (e.eventId === s.eventId ? { ...e, status: 'succeeded', persisted: true } : e)),
            })));
          }
        },
      }).catch(() => { /* 补报失败不阻断历史展示 */ });

      if (reconnect && !isStale()) {
        const runMap: Record<string, string> = {};
        for (const m of normalized) {
          if (m.runId) runMap[m.runId] = sessionId;
        }
        // 先回放本 run 已收公开事件（不重复写进度），再按 last_seq 续传
        for (const item of listProgressForSession(requestScope, runMap)) {
          if (item.sessionId !== sessionId) continue;
          if (!progressNeedsReconnect(item.progress)) continue;
          const msg = normalized.find((m) => m.runId === item.runId);
          for (const rawEv of item.progress.events) {
            handleStreamEvent(sessionId, item.runId, msg?.id || '', normalizeStreamEvent(rawEv), { live: false });
          }
          startRunStream(sessionId, item.runId, msg?.id || '', false);
        }
        for (const r of safeReadActiveRuns().filter((x) => x.sessionId === sessionId)) {
          if (!runMap[r.runId]) continue;
          const progress = loadProgress(requestScope, r.runId);
          if (progressNeedsReconnect(progress)) startRunStream(sessionId, r.runId, r.messageId, false);
        }
      }
      return normalized;
    } catch (err) {
      if (isStale()) return [];
      if (!(err instanceof ApiError && err.code === 11001)) {
        setToast(`加载消息失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return [];
    }
  }, [client, dispatchDesktopEvents, handleStreamEvent, scope, startRunStream]);

  const selectSession = useCallback(async (sessionId: string) => {
    abortActiveRuns();
    setCurrentSessionId(sessionId);
    currentSessionRef.current = sessionId;
    setMessages([]);
    syncSessionIdToUrl(sessionId);
    ensureSessionStream(sessionId);
    setPendingStates({});
    setBanner('');
    await refreshMessages(sessionId);
  }, [abortActiveRuns, ensureSessionStream, refreshMessages]);

  const newChat = useCallback(() => {
    abortActiveRuns();
    stopSessionStream();
    refreshSeqRef.current += 1;
    setCurrentSessionId('');
    currentSessionRef.current = '';
    syncSessionIdToUrl('');
    setMessages([]);
    setPendingStates({});
    setBanner('');
  }, [abortActiveRuns, stopSessionStream]);

  const deleteSession = useCallback(async (sessionId: string) => {
    if (!sessionId) return;
    try {
      await client.deleteSession(sessionId);
      setSessions((prev) => prev.filter((s) => String(s.session_id || s.id || '') !== sessionId));
      commitUnread(clearUnread(unreadRef.current, sessionId));
      if (currentSessionRef.current === sessionId) {
        newChat();
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 11001)) {
        setToast(`删除会话失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, [client, newChat, commitUnread]);

  const send = useCallback(async (text: string, responseMode: ResponseMode, modelId?: string, enableThinking?: boolean, reasoningEffort?: string, desktop?: import('@/desktop/tools').DesktopScope, extensions?: Record<string, unknown>) => {
    if (sendingRef.current) return;
    const content = text.trim();
    if (!content) return;
    sendingRef.current = true;
    setSending(true);
    setToast('');

    const sid = currentSessionRef.current;
    const preemptedRunIds = responseMode !== 'background'
      ? Array.from(foregroundRunsRef.current.get(sid) || [])
      : [];
    const pendingId = `pending_${newId()}`;
    const startedAtMs = Date.now();
    const now = new Date(startedAtMs).toISOString();
    setMessages((prev) => [...prev, {
      id: `local_${newId()}`,
      role: 'user',
      content,
      runId: '',
      replyToMessageId: '',
      events: [],
      approval: null,
      clarification: null,
      status: '',
      streaming: false,
      persisted: true,
      historical: false,
      createdAt: now,
    }, {
      id: pendingId,
      role: 'assistant',
      content: '',
      runId: '',
      replyToMessageId: '',
      events: [],
      approval: null,
      clarification: null,
      status: 'streaming',
      streaming: true,
      persisted: false,
      historical: false,
      createdAt: now,
      startedAtMs,
    }]);

    try {
      const env = await client.sendMessage(content, {
        sessionId: sid,
        idempotencyKey: newId(),
        desktop,
        modelId,
        enableThinking,
        reasoningEffort,
        ...(extensions ? { extensions } : {}),
      });
      const data = assertOk<Record<string, unknown>>(env);
      const newSid = String(data.session_id || sid);
      const runId = String(data.run_id || data.runId || '');
      // 拿到 run_id 后立即绑定本机根轮次，冻结值取本次发送时刻的桌面权限快照。
      if (desktop && runId) bindLocalDesktopRun(desktop, runId, newSid, scopeKeyOf(scopeRef.current));
      if (responseMode !== 'background' && data.status !== 'background') {
        for (const oldRunId of preemptedRunIds) {
          if (!oldRunId || oldRunId === runId) continue;
          invalidateRun(oldRunId, '同会话新前台轮次抢占');
          removeForegroundRun(sid, oldRunId);
        }
      }
      if (newSid && newSid !== sid) {
        if (currentSessionRef.current === sid) {
          setCurrentSessionId(newSid);
          currentSessionRef.current = newSid;
          syncSessionIdToUrl(newSid);
          ensureSessionStream(newSid);
        }
        void refreshSessions();
      }
      handleDataResponse(newSid, data, pendingId);
    } catch (err) {
      if (currentSessionRef.current === sid) {
        const errMsg: ChatMessage = {
          id: `err_${newId()}`,
          role: 'assistant',
          content: '',
          runId: '',
          replyToMessageId: '',
          events: [],
          approval: null,
          clarification: null,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          streaming: false,
          persisted: true,
          historical: false,
          createdAt: new Date().toISOString(),
        };
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === pendingId);
          if (idx < 0) return [...prev, errMsg];
          const next = [...prev];
          next[idx] = errMsg;
          return next;
        });
      }
      if (!(err instanceof ApiError && err.code === 11001)) {
        setToast(err instanceof Error ? err.message : '发送失败');
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [client, ensureSessionStream, handleDataResponse, refreshSessions, removeForegroundRun]);

  /** 审批动作：服务端确认前不乐观更新；冲突时刷新权威状态。 */
  const approve = useCallback(async (approvalId: string, argsHash: string, idempotencyKey: string) => {
    const sid = currentSessionRef.current;
    try {
      const env = await client.approve({ sessionId: sid, approvalId, argsHash, idempotencyKey });
      const data = assertOk<Record<string, unknown>>(env);
      if (data?.status === 'streaming' || data?.status === 'background') {
        handleDataResponse(sid, data);
      } else {
        await refreshMessages(sid, { reconnect: false });
      }
      void refreshSessions();
      return data;
    } catch (err) {
      if (err instanceof ApiError && (err.code === 13005 || err.status === 409)) {
        await refreshMessages(sid, { reconnect: false });
      }
      throw err;
    }
  }, [client, handleDataResponse, refreshMessages, refreshSessions]);

  const reject = useCallback(async (approvalId: string, argsHash: string, idempotencyKey: string) => {
    const sid = currentSessionRef.current;
    try {
      const env = await client.reject({ sessionId: sid, approvalId, argsHash, idempotencyKey });
      const data = assertOk<Record<string, unknown>>(env);
      if (data?.status === 'streaming' || data?.status === 'background') {
        handleDataResponse(sid, data);
      } else {
        await refreshMessages(sid, { reconnect: false });
      }
      void refreshSessions();
      return data;
    } catch (err) {
      if (err instanceof ApiError && (err.code === 13005 || err.status === 409)) {
        await refreshMessages(sid, { reconnect: false });
      }
      throw err;
    }
  }, [client, handleDataResponse, refreshMessages, refreshSessions]);

  /** 追问/前端事件动作：统一走 kind=action。 */
  const sendAction = useCallback(async (action: Record<string, unknown>, replyToMessageId?: string) => {
    const sid = currentSessionRef.current;
    try {
      const env = await client.sendAction(action, { sessionId: sid, idempotencyKey: newId(), replyToMessageId });
      const data = assertOk<Record<string, unknown>>(env);
      if (data?.status === 'streaming' || data?.status === 'background') {
        handleDataResponse(sid, data);
      } else {
        await refreshMessages(sid, { reconnect: false });
      }
      void refreshSessions();
      return data;
    } catch (err) {
      if (err instanceof ApiError && (err.code === 13005 || err.status === 409)) {
        await refreshMessages(sid, { reconnect: false });
      }
      throw err;
    }
  }, [client, handleDataResponse, refreshMessages, refreshSessions]);

  const cancelRun = useCallback(async (runId: string) => {
    try {
      const env = await client.cancelRun({
        sessionId: currentSessionRef.current,
        runId,
        idempotencyKey: newId(),
      });
      assertOk(env);
      invalidateRun(runId, '用户取消');
      removeForegroundRun(currentSessionRef.current, runId);
      const ctrl = activeRunsRef.current.get(runId);
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
        activeRunsRef.current.delete(runId);
      }
      setMessages((prev) => prev.map((m) => (m.runId === runId ? { ...m, streaming: false, status: 'canceled' } : m)));
      removeActiveRun(runId);
    } catch (err) {
      setToast(err instanceof Error ? err.message : '取消失败');
    }
  }, [client, removeActiveRun, removeForegroundRun]);

  const regenerate = useCallback(async (replyToMessageId: string, desktop?: import('@/desktop/tools').DesktopScope) => {
    const sid = currentSessionRef.current;
    const preemptedRunIds = Array.from(foregroundRunsRef.current.get(sid) || []);
    const pendingId = `pending_${newId()}`;
    const startedAtMs = Date.now();
    setMessages((prev) => [...prev, {
      id: pendingId,
      role: 'assistant',
      content: '',
      runId: '',
      replyToMessageId,
      events: [],
      approval: null,
      clarification: null,
      status: 'streaming',
      streaming: true,
      persisted: false,
      historical: false,
      createdAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
    }]);
    try {
      const env = await client.regenerate({
        desktop,
        sessionId: sid,
        replyToMessageId,
        idempotencyKey: newId(),
      });
      const data = assertOk<Record<string, unknown>>(env);
      const runId = String(data.run_id || data.runId || '');
      if (desktop && runId) bindLocalDesktopRun(desktop, runId, sid, scopeKeyOf(scopeRef.current));
      for (const oldRunId of preemptedRunIds) {
        if (!oldRunId || oldRunId === runId) continue;
        invalidateRun(oldRunId, '同会话新前台轮次抢占');
        removeForegroundRun(sid, oldRunId);
      }
      handleDataResponse(sid, data, pendingId);
      void refreshSessions();
    } catch (err) {
      if (currentSessionRef.current === sid) {
        const errMsg: ChatMessage = {
          id: `err_${newId()}`,
          role: 'assistant',
          content: '',
          runId: '',
          replyToMessageId,
          events: [],
          approval: null,
          clarification: null,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          streaming: false,
          persisted: true,
          historical: false,
          createdAt: new Date().toISOString(),
        };
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === pendingId);
          if (idx < 0) return [...prev, errMsg];
          const next = [...prev];
          next[idx] = errMsg;
          return next;
        });
      }
      setToast(err instanceof Error ? err.message : '重新生成失败');
    }
  }, [client, handleDataResponse, refreshSessions, removeForegroundRun]);

  const onClientEventState = useCallback((s: { eventId: string; state: ClientEventState }) => {
    setPendingStates((prev) => ({ ...prev, [s.eventId]: s.state }));
    if (s.state === 'succeeded' || s.state === 'claimed_elsewhere') {
      setMessages((prev) => prev.map((m) => ({
        ...m,
        events: (m.events || []).map((e) => (e.eventId === s.eventId && s.state === 'succeeded'
          ? { ...e, status: 'succeeded', persisted: true }
          : e)),
      })));
    }
  }, []);

  /** 订阅用户维度通知流（后台任务完成/审批卡片通知）：只更新会话内容，不再弹横幅或系统通知。 */
  const connectUserStream = useCallback((token: string) => {
    if (!token) return;
    if (userStreamRef.current) {
      try { userStreamRef.current.abort(); } catch { /* ignore */ }
    }
    const ctrl = new AbortController();
    userStreamRef.current = ctrl;
    let connectionLive = true;
    let connectedBefore = false;

    client.connectUser({
      signal: ctrl.signal,
      onStatus: (st) => {
        if (st.state === 'reconnecting') {
          connectionLive = false;
          connectedBefore = true;
        } else if (st.state === 'connecting_user' || st.state === 'connecting') {
          if (connectedBefore) connectionLive = false;
          connectedBefore = true;
        } else if (st.state === 'open') {
          connectedBefore = true;
        }
      },
      onEvent: (ev) => {
        const p = ev.payload || {};
        const sid = ev.sessionId || String(p.session_id || '');
        const rid = ev.runId || String(p.run_id || '');
        const parentRunId = ev.parentRunId || String(p.parent_run_id || p.parentRunId || '');
        const reply = String(p.reply || (p.output as Record<string, unknown>)?.reply || '');

        if (rid && parentRunId) bindDesktopChildRun(rid, parentRunId);
        if (rid && Array.isArray(p.interactive_events) && p.interactive_events.length > 0) {
          const persisted = ev.persisted === true;
          const events = normalizeInteractiveEvents(p.interactive_events, {
            runId: rid,
            parentRunId,
            persisted,
            actionable: persisted,
          });
          dispatchDesktopEvents({
            sessionId: sid,
            runId: rid,
            parentRunId,
            events,
            persisted,
            live: connectionLive,
          });
        }

        // 未打开的会话：打未读红点并顶到「最近活跃」最前；当前会话直接更新消息。
        if (sid && sid !== currentSessionRef.current) {
          const next = markUnread(unreadRef.current, sid, Date.now());
          commitUnread(next);
          setSessions((prev) => applyUnreadBumps(prev, next));
        }

        if (sid && sid === currentSessionRef.current) {
          setMessages((prev) => {
            let idx = prev.findIndex((m) => m.runId === rid || (ev.messageId && m.id === ev.messageId));
            if (idx < 0) {
              return [...prev, {
                id: ev.messageId || String(p.message_id || newId()),
                role: 'assistant',
                content: reply,
                runId: rid,
                parentRunId,
                replyToMessageId: '',
                events: ((p.interactive_events as Array<Record<string, unknown>>) || []).map((e) => ({
                  eventId: String(e.event_id || e.id || ''),
                  type: String(e.type || 'event'),
                  blocking: Boolean(e.blocking),
                  status: 'pending',
                  payload: e,
                  persisted: true,
                  actionable: true,
                })),
                approval: p.approval_id || p.approval ? {
                  approvalId: String(p.approval_id || (p.approval as Record<string, unknown>)?.approval_id || ''),
                  bundle: (p.approval as Record<string, unknown>) || {},
                  argsHash: String((p.approval as Record<string, unknown>)?.args_hash || ''),
                  toolOrIntent: String((p.approval as Record<string, unknown>)?.tool_or_intent || ''),
                  actionSnapshot: (p.approval as Record<string, unknown>)?.action_snapshot as Record<string, unknown> | undefined,
                  persisted: true,
                  actionable: true,
                  state: 'pending',
                } : null,
                clarification: null,
                status: String(p.status || ''),
                streaming: false,
                persisted: true,
                historical: false,
                fromBackgroundNotify: true,
                createdAt: new Date().toISOString(),
              }];
            }
            const m = { ...prev[idx] };
            if (parentRunId && !m.parentRunId) m.parentRunId = parentRunId;
            if (reply) m.content = reply;
            m.streaming = false;
            m.status = String(p.status || m.status);
            m.fromBackgroundNotify = true;
            if (!(m.historical && m.events?.length) && Array.isArray(p.interactive_events)) {
              m.events = (p.interactive_events as Array<Record<string, unknown>>).map((e) => ({
                eventId: String(e.event_id || e.id || ''),
                type: String(e.type || 'event'),
                blocking: Boolean(e.blocking),
                status: 'pending',
                payload: e,
                persisted: true,
                actionable: true,
              }));
            }
            if (p.approval_id || p.approval) {
              const bundle = (p.approval as Record<string, unknown>) || {};
              m.approval = {
                approvalId: String(p.approval_id || bundle.approval_id || ''),
                bundle,
                argsHash: String(bundle.args_hash || ''),
                toolOrIntent: String(bundle.tool_or_intent || ''),
                actionSnapshot: bundle.action_snapshot as Record<string, unknown> | undefined,
                persisted: true,
                actionable: true,
                state: 'pending',
              };
            }
            const next = [...prev];
            next[idx] = m;
            return next;
          });
        }
        void refreshSessions();
      },
    }).catch((err) => {
      // 流式服务离线时不影响普通聊天
      if (err instanceof ApiError && err.code === 11001) return;
      if (err instanceof Error && err.name === 'AbortError') return;
    });

    return () => {
      try { ctrl.abort(); } catch { /* ignore */ }
    };
  }, [client, refreshSessions, commitUnread, dispatchDesktopEvents]);

  const clearAll = useCallback(() => {
    abortAllStreams();
    refreshSeqRef.current += 1;
    sessionsSeqRef.current += 1;
    setSessions([]);
    setRefreshingSessions(false);
    setMessages([]);
    setPendingStates({});
    setBanner('');
    setCurrentSessionId('');
    currentSessionRef.current = '';
  }, [abortAllStreams]);

  const unreadSessionIds = useMemo(() => Object.keys(unread), [unread]);

  const loadMoreMessages = useCallback(async () => {
    const sid = currentSessionRef.current;
    const beforeId = nextBeforeRef.current;
    if (!sid || !beforeId || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.fetchMessagesPage(sid, { limit: 100, beforeId });
      if (sid !== currentSessionRef.current) return;
      setHasMoreMessages(page.hasMore);
      nextBeforeRef.current = page.nextBeforeId;
      const older = normalizeMessages(page.messages);
      if (older.length > 0) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const uniqueOlder = older.filter((m) => !seen.has(m.id));
          return uniqueOlder.length > 0 ? [...uniqueOlder, ...prev] : prev;
        });
      }
    } catch (err) {
      setToast(`加载更早消息失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingMore(false);
    }
  }, [client, loadingMore]);

  return useMemo(() => ({
    sessions,
    currentSessionId,
    messages,
    pendingStates,
    streamState,
    banner,
    toast,
    sending,
    refreshingSessions,
    hasMoreMessages,
    loadingMore,
    unreadSessionIds,
    setToast,
    setBanner,
    refreshSessions,
    refreshMessages,
    loadMoreMessages,
    selectSession,
    deleteSession,
    newChat,
    send,
    approve,
    reject,
    sendAction,
    cancelRun,
    regenerate,
    onClientEventState,
    connectUserStream,
    abortAllStreams,
    clearAll,
    getSessionIdFromUrl: readSessionIdFromUrl,
    clearSessionIdInUrl: () => syncSessionIdToUrl(''),
  }), [
    sessions, currentSessionId, messages, pendingStates, streamState, banner, toast, sending, refreshingSessions,
    hasMoreMessages, loadingMore, unreadSessionIds,
    refreshSessions, refreshMessages, loadMoreMessages, selectSession, deleteSession, newChat, send, approve, reject, sendAction,
    cancelRun, regenerate, onClientEventState, connectUserStream, abortAllStreams, clearAll,
  ]);
}

export type ChatWorkspace = ReturnType<typeof useChatWorkspace>;
export type { InteractiveEvent };
