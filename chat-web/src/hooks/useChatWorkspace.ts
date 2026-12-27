import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, assertOk, newId } from '@/lib/api/client';
import { ChatClient, isTerminalEvent, normalizeStreamEvent, progressNeedsReconnect } from '@/lib/stream/client';
import { extractPayload, listProgressForSession, loadProgress } from '@/lib/stream/progress';
import { reconcilePendingResults } from '@/lib/interaction/events';
import { assistantFromSyncData, assistantPlaceholder, mergeLocalTimings, normalizeMessages, parseToolSteps, parseUsage } from '@/lib/messages';
import type {
  ChatMessage,
  ClientEventState,
  InteractiveEvent,
  Scope,
  SessionSummary,
  StreamState,
} from '@/lib/types';
import { readJson, writeJson } from '@/lib/storage';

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

export function useChatWorkspace(client: ChatClient, scope: Scope) {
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
  const sessionStreamRef = useRef<{ sessionId: string; ctrl: AbortController; open: boolean } | null>(null);
  const userStreamRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const sessionsSeqRef = useRef(0);
  const sendingRef = useRef(false);
  // scope（用户身份）在异步回调中可能随登录态变化，用 ref 读取最新值。
  const scopeRef = useRef(scope);

  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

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

  const refreshSessions = useCallback(async (): Promise<SessionSummary[]> => {
    const seq = ++sessionsSeqRef.current;
    setRefreshingSessions(true);
    try {
      const list = await client.fetchSessions();
      const sorted = [...(list || [])].sort((a, b) => {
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

  /** 处理单个流式事件：增量拼接、最终包落定、persisted 解锁。 */
  const handleStreamEvent = useCallback((sessionId: string, runId: string, fallbackMessageId: string, ev: ReturnType<typeof normalizeStreamEvent>) => {
    if (sessionId && sessionId !== currentSessionRef.current) return;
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
          parentRunId: ev.parentRunId || '',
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
      const p = ev.payload || {};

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
  }, []);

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
    const entry = { sessionId, ctrl, open: false };
    sessionStreamRef.current = entry;
    client.connectSession({
      sessionId,
      signal: ctrl.signal,
      onStatus: (st) => {
        if (sessionStreamRef.current !== entry) return;
        entry.open = st.state === 'open';
        if (st.state === 'reconnecting') setStreamState('reconnecting');
      },
      onEvent: (ev) => {
        if (sessionStreamRef.current !== entry || currentSessionRef.current !== sessionId) return;
        const p = extractPayload(ev);
        const runId = String(ev.runId || p.run_id || '');
        if (!runId) return;
        const messageId = String(p.message_id || '');
        handleStreamEvent(sessionId, runId, messageId, ev);
        if (isTerminalEvent(ev)) removeActiveRun(runId);
      },
    }).catch(() => {
      if (sessionStreamRef.current === entry) {
        entry.open = false;
      }
    }).finally(() => {
      if (sessionStreamRef.current === entry) {
        sessionStreamRef.current = null;
      }
    });
  }, [client, handleStreamEvent, removeActiveRun, stopSessionStream]);

  /** 建立某 run 的流式订阅；已存在则跳过，避免重复连接。 */
  const startRunStream = useCallback((sessionId: string, runId: string, messageId: string) => {
    if (!runId || !sessionId) return;
    if (sessionId !== currentSessionRef.current) return;
    if (activeRunsRef.current.has(runId)) return;
    const ctrl = new AbortController();
    activeRunsRef.current.set(runId, ctrl);
    const isCurrent = () => activeRunsRef.current.get(runId) === ctrl && currentSessionRef.current === sessionId;

    client.connectRun({
      sessionId,
      runId,
      signal: ctrl.signal,
      onEvent: (ev) => {
        if (!isCurrent()) return;
        handleStreamEvent(sessionId, runId, messageId, ev);
        if (isTerminalEvent(ev)) removeActiveRun(runId);
      },
      onStatus: (st) => {
        if (!isCurrent()) return;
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
  }, [ensureSessionStream, startRunStream]);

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
            handleStreamEvent(sessionId, item.runId, msg?.id || '', normalizeStreamEvent(rawEv));
          }
          startRunStream(sessionId, item.runId, msg?.id || '');
        }
        for (const r of safeReadActiveRuns().filter((x) => x.sessionId === sessionId)) {
          if (!runMap[r.runId]) continue;
          const progress = loadProgress(requestScope, r.runId);
          if (progressNeedsReconnect(progress)) startRunStream(sessionId, r.runId, r.messageId);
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
  }, [client, handleStreamEvent, scope, startRunStream]);

  const selectSession = useCallback(async (sessionId: string) => {
    abortActiveRuns();
    setCurrentSessionId(sessionId);
    currentSessionRef.current = sessionId;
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
      if (currentSessionRef.current === sessionId) {
        newChat();
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 11001)) {
        setToast(`删除会话失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, [client, newChat]);

  const send = useCallback(async (text: string, modelId?: string, enableThinking?: boolean, reasoningEffort?: string, extensions?: Record<string, unknown>) => {
    if (sendingRef.current) return;
    const content = text.trim();
    if (!content) return;
    sendingRef.current = true;
    setSending(true);
    setToast('');

    const sid = currentSessionRef.current;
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
        modelId,
        enableThinking,
        reasoningEffort,
        ...(extensions ? { extensions } : {}),
      });
      const data = assertOk<Record<string, unknown>>(env);
      const newSid = String(data.session_id || sid);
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
  }, [client, handleDataResponse, refreshSessions]);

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
  }, [client, removeActiveRun]);

  const regenerate = useCallback(async (replyToMessageId: string) => {
    const sid = currentSessionRef.current;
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
        sessionId: sid,
        replyToMessageId,
        idempotencyKey: newId(),
      });
      const data = assertOk<Record<string, unknown>>(env);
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
  }, [client, handleDataResponse, refreshSessions]);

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

  /** 订阅用户维度通知流（后台任务完成/审批卡片通知）。 */
  const connectUserStream = useCallback((token: string) => {
    if (!token) return;
    if (userStreamRef.current) {
      try { userStreamRef.current.abort(); } catch { /* ignore */ }
    }
    const ctrl = new AbortController();
    userStreamRef.current = ctrl;

    client.connectUser({
      signal: ctrl.signal,
      onEvent: (ev) => {
        const p = ev.payload || {};
        const sid = ev.sessionId || String(p.session_id || '');
        const rid = ev.runId || String(p.run_id || '');
        const reply = String(p.reply || (p.output as Record<string, unknown>)?.reply || '');
        setBanner(reply ? `后台任务完成：${reply}` : '收到后台任务通知');

        if (sid && sid === currentSessionRef.current) {
          setMessages((prev) => {
            let idx = prev.findIndex((m) => m.runId === rid || (ev.messageId && m.id === ev.messageId));
            if (idx < 0) {
              return [...prev, {
                id: ev.messageId || String(p.message_id || newId()),
                role: 'assistant',
                content: reply,
                runId: rid,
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
                createdAt: new Date().toISOString(),
              }];
            }
            const m = { ...prev[idx] };
            if (reply) m.content = reply;
            m.streaming = false;
            m.status = String(p.status || m.status);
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
  }, [client, refreshSessions]);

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
    hasMoreMessages, loadingMore,
    refreshSessions, refreshMessages, loadMoreMessages, selectSession, deleteSession, newChat, send, approve, reject, sendAction,
    cancelRun, regenerate, onClientEventState, connectUserStream, abortAllStreams, clearAll,
  ]);
}

export type ChatWorkspace = ReturnType<typeof useChatWorkspace>;
export type { InteractiveEvent };
