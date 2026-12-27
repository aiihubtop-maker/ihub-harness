import { ApiError, assertOk, newId } from '@/lib/api/client';
import type { ChatActionPayload, ClientEventState, Scope } from '@/lib/types';
import { getStorage, readJson, removeItem, writeJson } from '@/lib/storage';

/**
 * 前端业务事件客户端流程（Q31）：
 * - 点击经 Gateway 发 kind=action 的 client_execute 原子认领，获准后才执行；
 * - 执行结果经 client_result 回传，阻塞事件由 DM 恢复一次；
 * - 执行后断网丢回执：保存待补报结果（含稳定 idempotency_key），下次重连/加载先核对历史最新状态再补报；
 * - 多端并发认领只成功一次：409/13005 时刷新事件状态，不重复执行。
 */

const PREFIX = 'ihub:pending_results:';

export interface PendingResultRecord {
  eventId: string;
  sessionId: string;
  executeKey: string;
  resultKey: string;
  result?: unknown;
  phase: 'init' | 'claimed' | 'result_pending';
  grant?: unknown;
  updatedAt?: number;
}

export interface EventStateReport {
  eventId: string;
  state: ClientEventState;
  result?: unknown;
  error?: string;
  latest?: unknown;
}

function scopeKey(scope: Scope): string {
  return `${PREFIX}${scope?.userKey || 'anon'}`;
}

export function loadPendingResults(scope: Scope): Record<string, PendingResultRecord> {
  if (!getStorage()) return {};
  return readJson<Record<string, PendingResultRecord>>(scopeKey(scope), {});
}

function savePendingResults(scope: Scope, map: Record<string, PendingResultRecord>) {
  if (!getStorage()) return;
  try {
    if (Object.keys(map).length === 0) removeItem(scopeKey(scope));
    else writeJson(scopeKey(scope), map);
  } catch {
    // ignore
  }
}

export function getPendingResult(scope: Scope, eventId: string): PendingResultRecord | null {
  return loadPendingResults(scope)[eventId] || null;
}

export function savePendingResult(scope: Scope, record: PendingResultRecord): PendingResultRecord {
  const map = loadPendingResults(scope);
  map[record.eventId] = { ...map[record.eventId], ...record, updatedAt: Date.now() };
  savePendingResults(scope, map);
  return map[record.eventId];
}

export function removePendingResult(scope: Scope, eventId: string) {
  const map = loadPendingResults(scope);
  if (map[eventId]) {
    delete map[eventId];
    savePendingResults(scope, map);
  }
}

export function listPendingResults(scope: Scope, sessionId?: string): PendingResultRecord[] {
  return Object.values(loadPendingResults(scope)).filter((r) => !sessionId || r.sessionId === sessionId);
}

function findEventInMessages(messages: Array<Record<string, unknown>>, eventId: string) {
  for (const m of messages || []) {
    const events = (m.interactive_events || m.interactiveEvents || []) as Array<Record<string, unknown>>;
    for (const ev of events) {
      const id = ev.event_id || ev.eventId || ev.id;
      if (id === eventId) return ev;
    }
  }
  return null;
}

/** 为同一事件复用稳定的幂等键（execute / result），避免断网重试重复执行。 */
export function ensureEventKeys(scope: Scope, eventId: string, extra: { sessionId?: string } = {}): PendingResultRecord {
  const existing = getPendingResult(scope, eventId);
  if (existing) return existing;
  return savePendingResult(scope, {
    eventId,
    sessionId: extra.sessionId || '',
    executeKey: newId(),
    resultKey: newId(),
    result: undefined,
    phase: 'init',
  });
}

export interface ChatClientLike {
  sendAction: (action: ChatActionPayload, opts: { sessionId?: string; idempotencyKey?: string }) => Promise<{ code: number; message?: string; __httpStatus?: number; data?: unknown }>;
  fetchMessages: (sessionId: string) => Promise<Array<Record<string, unknown>>>;
}
export interface RunClientEventOptions {
  scope: Scope;
  sessionId?: string;
  eventId: string;
  executeCallback?: (grant: unknown) => Promise<unknown> | unknown;
  onState?: (report: EventStateReport) => void;
}

export interface RunClientEventResult {
  state: ClientEventState;
  result?: unknown;
  error?: string;
  latest?: unknown;
}

/** 完整认领→执行→回传流程；返回最终状态。 */
export async function runClientEvent(client: ChatClientLike, {
  scope, sessionId, eventId, executeCallback, onState,
}: RunClientEventOptions): Promise<RunClientEventResult> {
  const rec = ensureEventKeys(scope, eventId, { sessionId });
  const report = (state: ClientEventState, extra: Partial<EventStateReport> = {}) => onState?.({ eventId, state, ...extra });

  report('claiming');
  let grant: unknown;
  try {
    const env = await client.sendAction(
      { type: 'client_execute', target_id: eventId, payload: {} },
      { sessionId, idempotencyKey: rec.executeKey },
    );
    if (env.code === 13005 || env.__httpStatus === 409) {
      // 已被其他端认领或已处理：以服务端历史状态为准，不重复执行
      removePendingResult(scope, eventId);
      const latest = await refreshEventStatus(client, scope, sessionId, eventId);
      report('claimed_elsewhere', { latest });
      return { state: 'claimed_elsewhere', latest };
    }
    grant = assertOk(env);
  } catch (err) {
    if (err instanceof ApiError && (err.code === 13005 || err.status === 409)) {
      removePendingResult(scope, eventId);
      const latest = await refreshEventStatus(client, scope, sessionId, eventId);
      report('claimed_elsewhere', { latest });
      return { state: 'claimed_elsewhere', latest };
    }
    report('claim_failed', { error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  savePendingResult(scope, { ...rec, phase: 'claimed', grant, sessionId: sessionId || '' });

  report('executing');
  let result: unknown;
  try {
    result = executeCallback ? await executeCallback(grant) : { ok: true };
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  savePendingResult(scope, { ...rec, phase: 'result_pending', grant, result, sessionId: sessionId || '' });

  report('reporting');
  try {
    const env = await client.sendAction(
      { type: 'client_result', target_id: eventId, payload: { result } },
      { sessionId, idempotencyKey: rec.resultKey },
    );
    assertOk(env);
    removePendingResult(scope, eventId);
    report('succeeded', { result });
    return { state: 'succeeded', result };
  } catch (err) {
    // 结果未知：保存待补报（同 idempotency_key），下次重连/加载先核对再补报
    const message = err instanceof Error ? err.message : String(err);
    report('pending_retry', { result, error: message });
    return { state: 'pending_retry', result, error: message };
  }
}

export async function refreshEventStatus(client: ChatClientLike, scope: Scope, sessionId = '', eventId = '') {
  try {
    const messages = await client.fetchMessages(sessionId || '');
    const ev = findEventInMessages(messages, eventId || '');
    if (ev && ev.status === 'succeeded') {
      removePendingResult(scope, eventId || '');
    }
    return ev;
  } catch {
    return null;
  }
}

/**
 * 重连/加载历史后恢复丢回执结果：
 * 先核对服务端最新事件状态（已 succeeded 直接清理）；未完成则用原幂等键补报 client_result。
 */
const reconcilingKeys = new Set<string>();

export async function reconcilePendingResults(client: ChatClientLike, {
  scope, sessionId, onState,
}: { scope: Scope; sessionId?: string; onState?: (report: EventStateReport) => void }) {
  // 同一 scope+会话并发触发（切会话/刷新/点击补报）只允许一个核对补报流程，避免重复回传。
  const key = `${scopeKey(scope)}:${sessionId || ''}`;
  if (reconcilingKeys.has(key)) return;
  reconcilingKeys.add(key);
  try {
    const list = listPendingResults(scope, sessionId).filter((r) => r.phase === 'result_pending');
    for (const rec of list) {
      if (rec.result === undefined) continue;
      try {
        const messages = await client.fetchMessages(sessionId || '');
        const ev = findEventInMessages(messages, rec.eventId);
        if (ev && ev.status === 'succeeded') {
          removePendingResult(scope, rec.eventId);
          onState?.({ eventId: rec.eventId, state: 'succeeded', reconciled: true } as EventStateReport);
          continue;
        }
        if (!ev) continue;
        const env = await client.sendAction(
          { type: 'client_result', target_id: rec.eventId, payload: { result: rec.result } },
          { sessionId, idempotencyKey: rec.resultKey },
        );
        assertOk(env);
        removePendingResult(scope, rec.eventId);
        onState?.({ eventId: rec.eventId, state: 'succeeded', reconciled: true } as EventStateReport);
      } catch (err) {
        onState?.({
          eventId: rec.eventId,
          state: 'pending_retry',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    reconcilingKeys.delete(key);
  }
}

