import { device, eventRequiresApproval, executeDesktop } from '@/desktop/tools';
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
  claim?: ChatActionPayload;
  executeCallback?: (grant: unknown) => Promise<unknown> | unknown;
  onState?: (report: EventStateReport) => void;
}

export interface RunClientEventResult {
  state: ClientEventState;
  result?: unknown;
  error?: string;
  latest?: unknown;
}

function isUnknownError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { unknown?: unknown }).unknown === true);
}

function desktopReceiptPayload(eventId: string, result: unknown) {
  return { result, ...(eventId.startsWith('desktop_') ? { device: device() } : {}) };
}

/**
 * 组装桌面工具事件认领负载：
 * 只读事件走 client_execute；需审批事件走 approve 并携带 args_hash 与设备凭据。
 * 取值规则与 InteractionCard 手动流程完全一致。
 */
export function buildDesktopClaim(
  eventId: string,
  payload: Record<string, unknown>,
  requiresApproval: boolean,
): ChatActionPayload {
  return {
    type: requiresApproval ? 'approve' : 'client_execute',
    target_id: eventId,
    ...(requiresApproval ? { args_hash: String(payload?.args_hash || '') } : {}),
    payload: { device: device() },
  };
}

/** 正在本页执行的桌面事件：补报流程不得把在途认领误判为进程中断。 */
const activeEvents = new Set<string>();

/** 同一 scope+事件的在途完整流程：手动与自动入口共用，避免重复认领/执行。 */
const activeRuns = new Map<string, Promise<RunClientEventResult>>();

function runKey(scope: Scope, eventId: string): string {
  return `${scopeKey(scope)}:${eventId}`;
}

/** 完整认领→执行→回传流程；返回最终状态。 */
export function runClientEvent(client: ChatClientLike, opts: RunClientEventOptions): Promise<RunClientEventResult> {
  const key = runKey(opts.scope, opts.eventId);
  const inFlight = activeRuns.get(key);
  if (inFlight) return inFlight;
  const run = runClientEventInner(client, opts);
  activeRuns.set(key, run);
  void run.finally(() => {
    if (activeRuns.get(key) === run) activeRuns.delete(key);
  }).catch(() => {
    // 失败由调用方处理，这里只负责清理在途登记
  });
  return run;
}

async function runClientEventInner(client: ChatClientLike, {
  scope, sessionId, eventId, claim, executeCallback, onState,
}: RunClientEventOptions): Promise<RunClientEventResult> {
  activeEvents.add(eventId);
  try {
    const rec = ensureEventKeys(scope, eventId, { sessionId });
    const report = (state: ClientEventState, extra: Partial<EventStateReport> = {}) => onState?.({ eventId, state, ...extra });

    report('claiming');
    let grant: unknown;
    try {
      const env = await client.sendAction(
        claim ?? { type: 'client_execute', target_id: eventId, payload: {} },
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
      result = {
        ok: false,
        ...(isUnknownError(err) ? { unknown: true } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    }
    savePendingResult(scope, { ...rec, phase: 'result_pending', grant, result, sessionId: sessionId || '' });

    report('reporting');
    try {
      const env = await client.sendAction(
        { type: 'client_result', target_id: eventId, payload: desktopReceiptPayload(eventId, result) },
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
  } finally {
    activeEvents.delete(eventId);
  }
}

function hasUnfinishedClaim(rec: PendingResultRecord | null): rec is PendingResultRecord {
  return rec !== null && (rec.phase === 'claimed' || rec.phase === 'result_pending');
}

async function checkAuthorization(
  authorize?: () => boolean | Promise<boolean>,
): Promise<{ ok: boolean; reason?: string }> {
  if (!authorize) return { ok: true };
  try {
    return (await authorize()) ? { ok: true } : { ok: false };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function unknownHint(message: string): string {
  return message.includes('人工核对') ? message : `${message}；执行结果未知，请人工核对`;
}

function ensureUnknownHint(outcome: unknown): unknown {
  if (!outcome || typeof outcome !== 'object') return outcome;
  const record = outcome as { unknown?: unknown; error?: unknown };
  if (record.unknown !== true) return outcome;
  const current = typeof record.error === 'string' && record.error ? record.error : '执行结果未知';
  if (current.includes('人工核对')) return outcome;
  return { ...(outcome as Record<string, unknown>), error: unknownHint(current) };
}

/** 桌面工具事件入口的在途流程：避免自动与手动或重复派发并发执行。 */
const desktopRuns = new Map<string, Promise<RunClientEventResult>>();

/** 桌面工具事件前方待补报流程：只补发结果或按未知回执，绝不重新领取与执行。 */
async function resumeDesktopPending(
  client: ChatClientLike,
  scope: Scope,
  sessionId: string | undefined,
  rec: PendingResultRecord,
  eventId: string,
  onState?: (report: EventStateReport) => void,
): Promise<RunClientEventResult> {
  activeEvents.add(eventId);
  try {
    return await reconcileSinglePending(client, scope, sessionId, rec, onState);
  } finally {
    activeEvents.delete(eventId);
  }
}

/**
 * 桌面工具事件底座（手动与自动共用）：认领 → executeDesktop → client_result 回传。
 * - authorize 在认领前与执行前各校验一次；返回假值不得认领/不得执行并上报失败；
 * - 稳定幂等键与待补报语义沿用 runClientEvent；
 * - 已有待补报（已认领或已有结果）只补报，绝不重复领取后再次调用 Rust。
 */
export function runDesktopToolEvent(
  client: ChatClientLike,
  { scope, sessionId, eventId, payload, authorize, onState }: {
    scope: Scope;
    sessionId?: string;
    eventId: string;
    payload: Record<string, unknown>;
    authorize?: () => boolean | Promise<boolean>;
    onState?: (report: EventStateReport) => void;
  },
): Promise<RunClientEventResult> {
  const key = runKey(scope, eventId);
  const inFlightDesktop = desktopRuns.get(key);
  if (inFlightDesktop) return inFlightDesktop;
  // 手动入口正在处理同一事件时复用在途流程，避免重复认领或执行。
  const inFlightClient = activeRuns.get(key);
  if (inFlightClient) return inFlightClient;
  const run = runDesktopToolEventInner(client, { scope, sessionId, eventId, payload, authorize, onState });
  desktopRuns.set(key, run);
  void run.finally(() => {
    if (desktopRuns.get(key) === run) desktopRuns.delete(key);
  }).catch(() => {
    // 失败由调用方处理，这里只负责清理在途登记
  });
  return run;
}

async function runDesktopToolEventInner(
  client: ChatClientLike,
  { scope, sessionId, eventId, payload, authorize, onState }: {
    scope: Scope;
    sessionId?: string;
    eventId: string;
    payload: Record<string, unknown>;
    authorize?: () => boolean | Promise<boolean>;
    onState?: (report: EventStateReport) => void;
  },
): Promise<RunClientEventResult> {
  const report = (state: ClientEventState, extra: Partial<EventStateReport> = {}) => onState?.({ eventId, state, ...extra });

  const pendingBefore = getPendingResult(scope, eventId);
  if (hasUnfinishedClaim(pendingBefore)) {
    return resumeDesktopPending(client, scope, sessionId, pendingBefore, eventId, onState);
  }

  const preAuth = await checkAuthorization(authorize);
  if (!preAuth.ok) {
    const error = `授权校验未通过，未认领事件${preAuth.reason ? `：${preAuth.reason}` : ''}`;
    report('claim_failed', { error });
    return { state: 'claim_failed', error };
  }

  // 授权等待期间可能已有其他入口完成认领/执行或留下待补报，这里再次核对避免重复执行。
  const inFlightNow = activeRuns.get(runKey(scope, eventId));
  if (inFlightNow) return inFlightNow;
  const pendingAfter = getPendingResult(scope, eventId);
  if (hasUnfinishedClaim(pendingAfter)) {
    return resumeDesktopPending(client, scope, sessionId, pendingAfter, eventId, onState);
  }

  const requiresApproval = eventRequiresApproval(payload);
  const claim = buildDesktopClaim(eventId, payload, requiresApproval);

  return runClientEvent(client, {
    scope,
    sessionId,
    eventId,
    claim,
    executeCallback: async (grant) => {
      const execAuth = await checkAuthorization(authorize);
      if (!execAuth.ok) {
        // 已领取但授权失效：明确回传失败，绝不调用原生执行。
        return { ok: false, error: `授权校验未通过，未执行${execAuth.reason ? `：${execAuth.reason}` : ''}` };
      }
      try {
        return ensureUnknownHint(await executeDesktop(grant, eventId, payload));
      } catch (err) {
        if (isUnknownError(err)) {
          const message = err instanceof Error ? err.message : String(err);
          return { ok: false, unknown: true, error: unknownHint(message) };
        }
        throw err;
      }
    },
    onState,
  });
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
 * 核对并补报单条待补报记录（不重新执行）：
 * - 已认领未落结果：按结果未知回传并提示人工核对；
 * - 已有结果：先核对服务端状态，再用原 resultKey 补报 client_result。
 */
async function reconcileSinglePending(
  client: ChatClientLike,
  scope: Scope,
  sessionId: string | undefined,
  rec: PendingResultRecord,
  onState?: (report: EventStateReport) => void,
): Promise<RunClientEventResult> {
  try {
    let result = rec.result;
    const messages = await client.fetchMessages(sessionId || '');
    const ev = findEventInMessages(messages, rec.eventId);
    if (rec.phase === 'claimed') {
      if (ev && (ev.status === 'succeeded' || ev.status === 'failed')) {
        removePendingResult(scope, rec.eventId);
        onState?.({ eventId: rec.eventId, state: 'succeeded', reconciled: true } as EventStateReport);
        return { state: 'succeeded', latest: ev };
      }
      if (!ev) return { state: 'pending_retry', error: '事件尚未核对成功，无法补报' };
      result = { ok: false, unknown: true, error: '进程中断，执行结果未知，请人工核对' };
      savePendingResult(scope, { ...rec, phase: 'result_pending', result, sessionId: sessionId || '' });
    }
    if (result === undefined) return { state: 'pending_retry', error: '待补报结果缺失' };
    if (!rec.eventId.startsWith('desktop_') && ev && ev.status === 'succeeded') {
      removePendingResult(scope, rec.eventId);
      onState?.({ eventId: rec.eventId, state: 'succeeded', reconciled: true } as EventStateReport);
      return { state: 'succeeded', latest: ev };
    }
    if (!ev) return { state: 'pending_retry', error: '事件尚未核对成功，无法补报' };
    const env = await client.sendAction(
      { type: 'client_result', target_id: rec.eventId, payload: desktopReceiptPayload(rec.eventId, result) },
      { sessionId, idempotencyKey: rec.resultKey },
    );
    assertOk(env);
    removePendingResult(scope, rec.eventId);
    onState?.({ eventId: rec.eventId, state: 'succeeded', reconciled: true } as EventStateReport);
    return { state: 'succeeded', result };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    onState?.({ eventId: rec.eventId, state: 'pending_retry', error });
    return { state: 'pending_retry', result: rec.result, error };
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
    // 已认领但未落本地结果（进程中断/崩溃）：按结果未知补报，绝不重跑工具；
    // 仍在当前页面执行中的事件由 activeEvents 排除。
    const list = listPendingResults(scope, sessionId).filter((r) =>
      !activeEvents.has(r.eventId) && (r.phase === 'result_pending' || r.phase === 'claimed'));
    for (const rec of list) {
      await reconcileSinglePending(client, scope, sessionId, rec, onState);
    }
  } finally {
    reconcilingKeys.delete(key);
  }
}

