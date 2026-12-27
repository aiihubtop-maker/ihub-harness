import { ApiError, apiRequest, assertOk, getRuntimeConfig, newId, notifyUnauthorized } from '@/lib/api/client';
import { buildDesktopRequest, type DesktopScope } from '@/desktop/tools';
import type { RawStreamEvent, Scope, SessionsData, StreamEvent } from '@/lib/types';
import { createSSEParser } from '@/lib/stream/sse';
import { extractPayload, isOperablePayload, loadProgress, recordEvent } from '@/lib/stream/progress';

/** 归一化后的流式事件：额外保留外封包 `persisted` 布尔（DM 落库确认位）。 */
export type NormalizedStreamEvent = StreamEvent & { persisted: boolean };

function pickOuterPersisted(src: Record<string, unknown> | undefined): boolean {
  if (!src) return false;
  const value = src.persisted ?? src.Persisted;
  return value === true || value === 'true';
}

/** 归一化 Streamer 事件：后端字段大小写不统一，这里统一到 camelCase。 */
export function normalizeStreamEvent(raw: RawStreamEvent | StreamEvent): NormalizedStreamEvent {
  // 已归一化的事件再次归一化时保持幂等
  if (isNormalizedStreamEvent(raw)) {
    if (typeof (raw as unknown as { persisted?: unknown }).persisted === 'boolean') {
      return raw as NormalizedStreamEvent;
    }
    return { ...raw, persisted: pickOuterPersisted(raw as unknown as Record<string, unknown>) };
  }
  const src = raw as RawStreamEvent;
  return {
    eventId: src?.event_id ?? src?.eventId ?? src?.EventID ?? '',
    runId: src?.run_id ?? src?.runId ?? src?.RunID ?? '',
    parentRunId: src?.parent_run_id ?? src?.parentRunId ?? src?.ParentRunID ?? '',
    messageId: src?.message_id ?? src?.messageId ?? src?.MessageID ?? '',
    sessionId: src?.session_id ?? src?.sessionId ?? src?.SessionID ?? '',
    phase: String(src?.phase ?? src?.Phase ?? '').toLowerCase(),
    type: String(src?.type ?? src?.Type ?? '').toLowerCase(),
    seq: Number(src?.seq ?? src?.Seq ?? 0),
    payload: extractPayload(src),
    persisted: pickOuterPersisted(src as Record<string, unknown>),
    raw: src,
  };
}

function isNormalizedStreamEvent(ev: RawStreamEvent | StreamEvent): ev is StreamEvent {
  return typeof (ev as StreamEvent).raw === 'object' && (ev as StreamEvent).raw !== null
    && 'payload' in ev && 'seq' in ev && 'phase' in ev;
}

/** 终态判定：persisted 即终态；可操作 final 需等待紧随的 persisted 确认。 */
export function isTerminalEvent(ev: StreamEvent | null | undefined): boolean {
  if (!ev) return false;
  if (ev.type === 'persisted') return true;
  if (ev.phase !== 'final') return false;
  return !isOperablePayload(ev.payload);
}

/** 是否需要重连续传：缺 final、或 final 可操作但未收到 persisted。 */
export function progressNeedsReconnect(progress: { events?: (RawStreamEvent | StreamEvent)[] } | null | undefined): boolean {
  if (!progress || !progress.events?.length) return true;
  let sawFinal = false;
  let sawPersisted = false;
  for (const raw of progress.events) {
    const ev = normalizeStreamEvent(raw as RawStreamEvent);
    if (ev.phase === 'final') sawFinal = true;
    if (ev.type === 'persisted') sawPersisted = true;
  }
  if (!sawFinal) return true;
  if (sawPersisted) return false;
  const last = progress.events[progress.events.length - 1];
  return isOperablePayload(normalizeStreamEvent(last as RawStreamEvent).payload);
}

/** 连接失败（网络错误 / 非 2xx）后的重试退避上限。 */
const CONNECT_RETRY_MAX_MS = 30_000;
/** 连接建立后中途断开（未终态）的重试退避上限。 */
const DROP_RETRY_MAX_MS = 15_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (!signal) return;
    if (signal.aborted) {
      clearTimeout(t);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
  });
}

export interface StreamStatus {
  state: string;
  runId?: string;
  lastSeq?: number;
  attempt?: number;
  error?: string;
  payload?: unknown;
}

export interface ConnectRunOptions {
  sessionId?: string;
  runId?: string;
  signal?: AbortSignal;
  onEvent?: (ev: NormalizedStreamEvent) => void;
  onStatus?: (status: StreamStatus) => void;
}

/**
 * Gateway/Streamer 客户端。
 *
 * 发消息走 Gateway，收流式走 Streamer；流式使用 fetch + ReadableStream
 * 手读 chunk，以携带 Bearer 鉴权头（EventSource 不支持自定义头）。
 */
export class ChatClient {
  token: string;
  userKey: string;
  fetchImpl: typeof fetch | null;
  scope: Scope;

  constructor({ token, userKey, fetchImpl }: {
    token?: string;
    userKey?: string;
    fetchImpl?: typeof fetch | null;
  } = {}) {
    this.token = token || '';
    this.userKey = userKey || 'anon';
    this.fetchImpl = fetchImpl || null;
    this.scope = { userKey: this.userKey };
  }

  update({ token, userKey }: { token?: string; userKey?: string } = {}) {
    if (token !== undefined) this.token = token;
    if (userKey !== undefined) this.userKey = userKey;
    this.scope = { userKey: this.userKey };
  }

  /** 发送自然语言消息（固定流式下行）。 */
  sendMessage(text: string, { extensions, sessionId, replyToMessageId, idempotencyKey, modelId, enableThinking, reasoningEffort, desktop }: {
    sessionId?: string;
    replyToMessageId?: string;
    idempotencyKey?: string;
    desktop?: DesktopScope;
    extensions?: Record<string, unknown>;
    modelId?: string;
    enableThinking?: boolean;
    reasoningEffort?: string;
  } = {}) {
    const trimmedModelId = (modelId || '').trim();
    const effort = (reasoningEffort || '').trim();
    const parts = desktop
      ? buildDesktopRequest(desktop, extensions)
      : { extensions };
    return apiRequest('/api/v1/chat', {
      method: 'POST',
      token: this.token,
      body: {
        kind: 'message',
        ...(parts.extensions ? { extensions: parts.extensions } : {}),
        message: text,
        session_id: sessionId || '',
        reply_to_message_id: replyToMessageId || '',
        idempotency_key: idempotencyKey || newId(),
        ...(parts.desktop_device ? { desktop_device: parts.desktop_device } : {}),
        ...(trimmedModelId ? { model_id: trimmedModelId } : {}),
        ...(typeof enableThinking === 'boolean' ? { enable_thinking: enableThinking } : {}),
        ...(effort && effort !== 'off' ? { reasoning_effort: effort } : {}),
      },
    });
  }

  /**
   * 所有交互（审批/拒绝/取消/重新生成/选项表单/反馈/前端事件认领与回传）
   * 统一走 kind=action。
   */
  sendAction(action: Record<string, unknown>, { desktop, extensions, sessionId, idempotencyKey, replyToMessageId, token }: {
    sessionId?: string;
    idempotencyKey?: string;
    replyToMessageId?: string;
    token?: string;
    desktop?: DesktopScope;
    extensions?: Record<string, unknown>;
  } = {}) {
    return apiRequest('/api/v1/chat', {
      method: 'POST',
      token: token ?? this.token,
      body: {
        kind: 'action',
        ...(action.type === 'regenerate' ? buildDesktopRequest(desktop, extensions) : {}),
        session_id: sessionId || '',
        reply_to_message_id: replyToMessageId || '',
        idempotency_key: idempotencyKey || newId(),
        action,
      },
    });
  }

  approve({ sessionId, approvalId, argsHash, idempotencyKey }: {
    sessionId?: string; approvalId: string; argsHash: string; idempotencyKey?: string;
  }) {
    return this.sendAction(
      { type: 'approve', target_id: approvalId, args_hash: argsHash, payload: { approval_id: approvalId, args_hash: argsHash } },
      { sessionId, idempotencyKey },
    );
  }

  reject({ sessionId, approvalId, argsHash, idempotencyKey }: {
    sessionId?: string; approvalId: string; argsHash?: string; idempotencyKey?: string;
  }) {
    return this.sendAction(
      { type: 'reject', target_id: approvalId, args_hash: argsHash || '', payload: {} },
      { sessionId, idempotencyKey },
    );
  }

  cancelRun({ sessionId, runId, idempotencyKey }: { sessionId?: string; runId: string; idempotencyKey?: string }) {
    return this.sendAction({ type: 'cancel', target_id: runId, payload: {} }, { sessionId, idempotencyKey });
  }

  regenerate({ sessionId, replyToMessageId, idempotencyKey, extensions, desktop }: {
    desktop?: DesktopScope;
    extensions?: Record<string, unknown>;
    sessionId?: string; replyToMessageId: string; idempotencyKey?: string;
  }) {
    return this.sendAction({ type: 'regenerate', target_id: replyToMessageId, payload: {} }, { sessionId, replyToMessageId, idempotencyKey, extensions, desktop });
  }

  async fetchSessions(): Promise<Record<string, unknown>[]> {
    const env = await apiRequest('/api/v1/sessions', { method: 'GET', token: this.token });
    const data = assertOk(env) as SessionsData | null;
    return (data?.sessions || data?.list || []) as Record<string, unknown>[];
  }

  async fetchMessagesPage(
    sessionId: string,
    opts?: { limit?: number; beforeId?: string },
  ): Promise<{ messages: Record<string, unknown>[]; hasMore: boolean; nextBeforeId: string }> {
    const params = new URLSearchParams();
    if (opts?.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts?.beforeId) params.set('before_id', opts.beforeId);
    const qs = params.toString();
    const env = await apiRequest(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ''}`, {
      method: 'GET', token: this.token,
    });
    const data = assertOk(env) as { messages?: unknown[]; has_more?: boolean; next_before_id?: string } | null;
    return {
      messages: (data?.messages || []) as Record<string, unknown>[],
      hasMore: Boolean(data?.has_more),
      nextBeforeId: String(data?.next_before_id || ''),
    };
  }

  async fetchMessages(sessionId: string): Promise<Record<string, unknown>[]> {
    const page = await this.fetchMessagesPage(sessionId);
    return page.messages;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const env = await apiRequest(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE', token: this.token,
    });
    assertOk(env);
  }

  /**
   * 经 Streamer SSE 接收指定 run 的公开事件：
   * 按 Bearer 鉴权，按 last_seq 断线续传，重复事件按 (run,seq,type) 去重；
   * 可操作最终包等待 persisted 确认。
   */
  async connectRun({ sessionId, runId, onEvent, onStatus, signal }: ConnectRunOptions = {}): Promise<void> {
    if (!runId) return;
    const cfg = getRuntimeConfig();
    const fetchImpl = this.fetchImpl || cfg.fetchImpl;
    if (!fetchImpl) throw new ApiError('fetch unavailable', -1, 0);
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) return;
      const progress = loadProgress(this.scope, runId);
      const lastSeq = progress.lastSeq || 0;
      const url = `${cfg.streamerBase}/api/v1/stream?session_id=${encodeURIComponent(sessionId || '')}&run_id=${encodeURIComponent(runId)}&last_seq=${lastSeq}`;
      let resp: Response;
      try {
        onStatus?.({ state: 'connecting', runId, lastSeq, attempt });
        resp = await fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${this.token}`,
            'Cache-Control': 'no-cache',
          },
          signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (signal?.aborted) return;
        attempt += 1;
        onStatus?.({ state: 'reconnecting', runId, error: err instanceof Error ? err.message : String(err), attempt });
        await sleep(Math.min(CONNECT_RETRY_MAX_MS, 500 * attempt), signal).catch(() => {});
        continue;
      }
      if (signal?.aborted) return;
      if (resp.status === 401) {
        notifyUnauthorized({ code: 11001, message: 'stream unauthorized' });
        throw new ApiError('登录已失效，请重新登录', 11001, 401);
      }
      if (resp.status === 403) {
        throw new ApiError('无权访问该会话流', 11003, 403);
      }
      if (!resp.ok || !resp.body) {
        attempt += 1;
        onStatus?.({ state: 'reconnecting', runId, error: `stream status ${resp.status}`, attempt });
        await sleep(Math.min(CONNECT_RETRY_MAX_MS, 500 * attempt), signal).catch(() => {});
        continue;
      }
      attempt = 0;
      onStatus?.({ state: 'open', runId, lastSeq });
      const parser = createSSEParser();
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let streamEnded = false;
      try {
        for (;;) {
          if (signal?.aborted) return;
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') return;
            if (signal?.aborted) return;
            break;
          }
          if (chunk.done) {
            streamEnded = true;
            break;
          }
          const sseEvents = parser(decoder.decode(chunk.value, { stream: true }));
          for (const sse of sseEvents) {
            if (signal?.aborted) return;
            if (!sse.data || typeof sse.data !== 'object') continue;
            onStatus?.({ state: 'heartbeat', runId, payload: sse.data });
            const raw = sse.data as RawStreamEvent;
            const rawRun = raw.run_id ?? raw.runId ?? raw.RunID ?? '';
            if (rawRun && rawRun !== runId) {
              // 隔离其他 run 的事件，不混入当前进度
              continue;
            }
            const { duplicate } = recordEvent(this.scope, runId, raw as Record<string, unknown>);
            if (duplicate) continue; // 重连补发/重复包幂等
            const ev = normalizeStreamEvent(raw);
            onEvent?.(ev);
            if (isTerminalEvent(ev)) return;
          }
        }
      } finally {
        if (!streamEnded) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
      }
      // 连接断开但未终态：重新按 last_seq 续传
      await sleep(Math.min(DROP_RETRY_MAX_MS, 300 * (attempt + 1)), signal).catch(() => {});
    }
  }

  /**
   * 订阅用户维度通知流（background_notify 等）；按 (seq,type) 幂等。
   * 可选的 `allowPersisted` 默认 false：只放行 background_notify；
   * 开启后同时放行 DM 落库确认帧 `persisted`；`replay_gap` 始终过滤。
   */
  async connectUser({ onEvent, onStatus, signal, lastSeq = 0, allowPersisted = false }: {
    onEvent?: (ev: NormalizedStreamEvent) => void;
    onStatus?: (status: StreamStatus) => void;
    signal?: AbortSignal;
    lastSeq?: number;
    allowPersisted?: boolean;
  } = {}): Promise<void> {
    const cfg = getRuntimeConfig();
    const fetchImpl = this.fetchImpl || cfg.fetchImpl;
    if (!fetchImpl) throw new ApiError('fetch unavailable', -1, 0);
    let seq = lastSeq;
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) return;
      const url = `${cfg.streamerBase}/api/v1/stream?user_channel=1&last_seq=${seq}`;
      let resp: Response;
      try {
        onStatus?.({ state: 'connecting_user', attempt });
        resp = await fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${this.token}`,
            'Cache-Control': 'no-cache',
          },
          signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (signal?.aborted) return;
        attempt += 1;
        onStatus?.({ state: 'reconnecting', error: err instanceof Error ? err.message : String(err), attempt });
        await sleep(Math.min(CONNECT_RETRY_MAX_MS, 500 * attempt), signal).catch(() => {});
        continue;
      }
      if (signal?.aborted) return;
      if (resp.status === 401) {
        notifyUnauthorized({ code: 11001, message: 'stream unauthorized' });
        throw new ApiError('登录已失效，请重新登录', 11001, 401);
      }
      if (!resp.ok || !resp.body) {
        attempt += 1;
        onStatus?.({ state: 'reconnecting', error: `stream status ${resp.status}`, attempt });
        await sleep(Math.min(CONNECT_RETRY_MAX_MS, 500 * attempt), signal).catch(() => {});
        continue;
      }
      attempt = 0;
      onStatus?.({ state: 'open' });
      const parser = createSSEParser();
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let streamEnded = false;
      try {
        for (;;) {
          if (signal?.aborted) return;
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') return;
            if (signal?.aborted) return;
            break;
          }
          if (chunk.done) {
            streamEnded = true;
            break;
          }
          const sseEvents = parser(decoder.decode(chunk.value, { stream: true }));
          for (const sse of sseEvents) {
            if (signal?.aborted) return;
            if (!sse.data || typeof sse.data !== 'object') continue;
            const raw = sse.data as RawStreamEvent;
            const rawSeq = Number(raw.seq ?? raw.Seq ?? 0);
            if (rawSeq > 0) {
              if (rawSeq <= seq) continue; // 幂等：已消费
              seq = rawSeq;
            }
            const ev = normalizeStreamEvent(raw);
            // 用户通道承载后台任务完成通知与 DM 落库确认：
            // replay_gap 是补发缺口提示，若不过滤会被误当成任务完成而弹出 banner。
            const accepted = ev.type === 'background_notify' || (allowPersisted && ev.type === 'persisted');
            if (!accepted) continue;
            onEvent?.(ev);
          }
        }
      } finally {
        if (!streamEnded) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
      }
      await sleep(1000, signal).catch(() => {});
    }
  }

  /** 会话级常驻实时 SSE：进入会话建一次连接，避免每次发消息再新开 GET /stream（省一次 RTT）。 */
  async connectSession({ sessionId, onEvent, onStatus, signal }: {
    sessionId: string;
    onEvent?: (ev: NormalizedStreamEvent) => void;
    onStatus?: (st: StreamStatus) => void;
    signal?: AbortSignal;
  }): Promise<void> {
    const cfg = getRuntimeConfig();
    const fetchImpl = this.fetchImpl || cfg.fetchImpl;
    if (!fetchImpl || !sessionId) return;
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) return;
      const url = `${cfg.streamerBase}/api/v1/stream?session_id=${encodeURIComponent(sessionId)}&live_only=1`;
      let resp: Response;
      try {
        onStatus?.({ state: 'connecting', attempt });
        resp = await fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${this.token}`,
            'Cache-Control': 'no-cache',
          },
          signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (signal?.aborted) return;
        attempt += 1;
        onStatus?.({ state: 'reconnecting', error: err instanceof Error ? err.message : String(err), attempt });
        await sleep(Math.min(CONNECT_RETRY_MAX_MS, 500 * attempt), signal).catch(() => {});
        continue;
      }
      if (signal?.aborted) return;
      if (resp.status === 401) {
        notifyUnauthorized({ code: 11001, message: 'stream unauthorized' });
        throw new ApiError('登录已失效，请重新登录', 11001, 401);
      }
      if (!resp.ok || !resp.body) {
        attempt += 1;
        onStatus?.({ state: 'reconnecting', error: `stream status ${resp.status}`, attempt });
        await sleep(Math.min(CONNECT_RETRY_MAX_MS, 500 * attempt), signal).catch(() => {});
        continue;
      }
      attempt = 0;
      onStatus?.({ state: 'open' });
      const parser = createSSEParser();
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let streamEnded = false;
      try {
        for (;;) {
          if (signal?.aborted) return;
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') return;
            if (signal?.aborted) return;
            break;
          }
          if (chunk.done) {
            streamEnded = true;
            break;
          }
          const sseEvents = parser(decoder.decode(chunk.value, { stream: true }));
          for (const sse of sseEvents) {
            if (signal?.aborted) return;
            if (!sse.data || typeof sse.data !== 'object') continue;
            const raw = sse.data as RawStreamEvent;
            const ev = normalizeStreamEvent(raw);
            if (!ev.runId) continue;
            const { duplicate } = recordEvent(this.scope, ev.runId, raw as Record<string, unknown>);
            if (!duplicate) {
              onEvent?.(ev);
            }
          }
        }
      } finally {
        if (!streamEnded) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
      }
      await sleep(1000, signal).catch(() => {});
    }
  }
}
