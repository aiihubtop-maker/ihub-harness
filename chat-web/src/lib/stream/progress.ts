import type { RunProgress, Scope } from '@/lib/types';
import { getStorage, listKeysWithPrefix, readItem, removeItem, writeItem } from '@/lib/storage';

/**
 * 按 run 保存连续接收进度与已收公开事件，重连从 last_seq + 1 补发。
 *
 * 不保存令牌/内部快照（state_context 不进入公开事件）。
 */

const PREFIX = 'ihub:progress:';

function scopePrefix(scope: Scope): string {
  return `${PREFIX}${scope?.userKey || 'anon'}:`;
}

function key(scope: Scope, runId: string): string {
  return `${scopePrefix(scope)}${runId}`;
}

export function emptyProgress(runId: string): RunProgress {
  return { runId, lastSeq: 0, received: {}, events: [], updatedAt: 0 };
}

export function loadProgress(scope: Scope, runId: string): RunProgress {
  if (!runId) return emptyProgress(runId);
  try {
    const raw = readItem(key(scope, runId));
    if (!raw) return emptyProgress(runId);
    const parsed = JSON.parse(raw) as Partial<RunProgress>;
    return {
      runId,
      lastSeq: Number(parsed.lastSeq) || 0,
      received: parsed.received || {},
      events: Array.isArray(parsed.events) ? parsed.events : [],
      updatedAt: parsed.updatedAt || 0,
    };
  } catch {
    return emptyProgress(runId);
  }
}

export function saveProgress(scope: Scope, progress: RunProgress) {
  if (!progress?.runId) return;
  try {
    writeItem(key(scope, progress.runId), JSON.stringify(progress));
  } catch {
    // 忽略存储错误
  }
}

function eventKey(ev: Record<string, unknown>, runId = ''): string {
  const run = (ev.run_id as string) || (ev.RunID as string) || runId || '';
  const seq = Number(ev.seq ?? ev.Seq ?? 0);
  const type = (ev.type as string) || (ev.Type as string) || '';
  if (seq > 0) return `${run}|${seq}|${type}`;
  return (ev.event_id as string) || (ev.EventID as string) || `${run}|${type}|${ev.ts || ''}`;
}

/** 幂等记录事件并按 seq 连续推进 lastSeq（用于断线重连 last_seq）。 */
export function recordEvent(scope: Scope, runId: string, ev: Record<string, unknown>) {
  const progress = loadProgress(scope, runId);
  const k = eventKey(ev, runId);
  if (progress.received[k]) {
    return { progress, duplicate: true };
  }
  const seq = Number(ev.seq ?? ev.Seq ?? 0);
  progress.received[k] = true;
  progress.events.push(ev);
  // 连续进度：只把连续收到的最大 seq 作为 lastSeq，缺口不跳过
  if (seq > 0) {
    let next = progress.lastSeq;
    while (hasAnySeq(progress, runId, next + 1)) {
      next += 1;
    }
    progress.lastSeq = Math.max(progress.lastSeq, next);
  }
  progress.updatedAt = Date.now();
  saveProgress(scope, progress);
  return { progress, duplicate: false };
}

function hasAnySeq(progress: RunProgress, runId: string, seq: number): boolean {
  const prefix = `${runId}|${seq}|`;
  for (const k of Object.keys(progress.received)) {
    if (k.startsWith(prefix)) return true;
  }
  return false;
}

export interface SessionProgressItem {
  runId: string;
  sessionId: string;
  progress: RunProgress;
}

/** sessionRunMap: run_id -> session_id（由历史消息或本地记录提供）。 */
export function listProgressForSession(scope: Scope, sessionRunMap: Record<string, string>): SessionProgressItem[] {
  if (!getStorage()) return [];
  const out: SessionProgressItem[] = [];
  const prefix = scopePrefix(scope);
  for (const k of listKeysWithPrefix(prefix)) {
    const runId = k.slice(prefix.length);
    if (sessionRunMap[runId]) {
      out.push({ runId, sessionId: sessionRunMap[runId], progress: loadProgress(scope, runId) });
    }
  }
  return out;
}

export function clearProgress(scope: Scope, runId: string) {
  removeItem(key(scope, runId));
}

/**
 * 可操作结果门控：审批/追问/前端事件必须等 DM persisted 确认后才可点击。
 */
export function isOperablePayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  if (p.approval || p.approval_id) return true;
  if (p.clarification || p.ask_id) return true;
  if (Array.isArray(p.interactive_events) && p.interactive_events.length > 0) return true;
  const s = p.status;
  return s === 'needs_approval' || s === 'needs_clarification' || s === 'needs_client_execution';
}

/** 提取事件负载：后端可能下发 JSON 字符串或对象。 */
export function extractPayload(ev: unknown): Record<string, unknown> {
  const raw = (ev as Record<string, unknown> | null)?.payload ?? (ev as Record<string, unknown> | null)?.Payload ?? {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { text: raw };
    }
  }
  return (raw as Record<string, unknown>) || {};
}
