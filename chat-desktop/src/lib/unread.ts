import { readJson, removeItem, writeJson } from '@/lib/storage';
import type { Scope, SessionSummary } from '@/lib/types';

/**
 * 会话未读标记：键为会话 ID，值为后台回复到达的时间戳（ms）。
 * 同一份数据既驱动侧边栏小红点，也用于把会话顶到「最近活跃」最前。
 */
export type UnreadMap = Record<string, number>;

const KEY_PREFIX = 'ihub_unread_sessions';

/** 未读标记按用户隔离，避免换账号后串扰。 */
export function unreadKey(scope: Scope): string {
  return `${KEY_PREFIX}:${scope.userKey || ''}`;
}

/** 读取未读标记；存储损坏或非法条目一律丢弃，绝不让脏数据进入界面。 */
export function loadUnread(scope: Scope): UnreadMap {
  const raw = readJson<Record<string, unknown>>(unreadKey(scope), {});
  const out: UnreadMap = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, at] of Object.entries(raw)) {
    if (id && typeof at === 'number' && Number.isFinite(at) && at > 0) out[id] = at;
  }
  return out;
}

export function saveUnread(scope: Scope, map: UnreadMap): void {
  if (Object.keys(map).length === 0) {
    removeItem(unreadKey(scope));
    return;
  }
  writeJson(unreadKey(scope), map);
}

/** 标记未读；无会话 ID 时原样返回，便于调用方跳过无谓的写入。 */
export function markUnread(map: UnreadMap, sessionId: string, at: number): UnreadMap {
  if (!sessionId) return map;
  return { ...map, [sessionId]: at };
}

/** 清除未读；本来就没有该会话时返回同一引用，调用方可据此判断是否需要写存储。 */
export function clearUnread(map: UnreadMap, sessionId: string): UnreadMap {
  if (!sessionId || !(sessionId in map)) return map;
  const next = { ...map };
  delete next[sessionId];
  return next;
}

export function sessionIdOf(s: SessionSummary): string {
  return String(s.session_id || s.id || '');
}

/**
 * 把未读会话的 updated_at 抬到后台回复到达时间，使其排到「最近活跃」最前。
 * 服务端时间已经更新（用户随后又有新动作）时以服务端为准，不覆盖。
 */
export function applyUnreadBumps(sessions: SessionSummary[], map: UnreadMap): SessionSummary[] {
  if (!Object.keys(map).length) return sessions;
  return sessions.map((s) => {
    const at = map[sessionIdOf(s)];
    if (!at) return s;
    const current = Date.parse(String(s.updated_at || s.created_at || '')) || 0;
    if (at <= current) return s;
    return { ...s, updated_at: new Date(at).toISOString() };
  });
}
