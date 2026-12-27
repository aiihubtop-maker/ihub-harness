import { newId } from '@/lib/api/client';
import type {
  Approval,
  ChatMessage,
  Clarification,
  InteractiveEvent,
  MessageUsage,
  ToolStep,
} from '@/lib/types';

/**
 * 服务端消息 → 前端归一化模型的转换。
 *
 * 后端字段存在多种历史命名（snake_case / camelCase），
 * 这里统一收敛，避免各组件重复做兼容判断。
 */

function pick<T>(...values: (T | undefined | null | '' | false)[]): T | undefined {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '' && v !== false) return v;
  }
  return undefined;
}

function toInteractiveEvents(raw: unknown): InteractiveEvent[] {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((e) => {
    const ev = (e || {}) as Record<string, unknown>;
    return {
      eventId: String(pick(ev.event_id, ev.eventId, ev.id) ?? ''),
      type: String(pick(ev.type) ?? 'event'),
      title: pick(ev.title) as string | undefined,
      blocking: Boolean(ev.blocking),
      status: String(pick(ev.status) ?? 'pending'),
      result: ev.result,
      payload: (ev.payload as Record<string, unknown>) || ev,
      persisted: true,
      actionable: true,
    };
  });
}

function toApproval(m: Record<string, unknown>): Approval | null {
  const bundle = (m.approval as Record<string, unknown>) || {};
  const approvalId = pick(m.approval_id, bundle.approval_id, bundle.approvalId);
  if (!approvalId) return null;
  const state = String(pick(m.approval_state, bundle.state) ?? 'pending');
  return {
    approvalId: String(approvalId),
    bundle,
    argsHash: String(pick(bundle.args_hash, bundle.argsHash, m.args_hash) ?? ''),
    toolOrIntent: String(pick(bundle.tool_or_intent, bundle.toolOrIntent) ?? ''),
    actionSnapshot: (bundle.action_snapshot ?? bundle.actionSnapshot) as Record<string, unknown> | undefined,
    state: state as Approval['state'],
    persisted: true,
    actionable: !['approved', 'rejected', 'expired'].includes(state),
  };
}

function toClarification(m: Record<string, unknown>): Clarification | null {
  const cl = (m.clarification as Record<string, unknown>) || (m.ask_id ? { ask_id: m.ask_id } : null);
  if (!cl) return null;
  const askId = pick(cl.ask_id, cl.askId, m.ask_id);
  if (!askId) return null;
  return {
    askId: String(askId),
    kind: pick(cl.kind) ? String(pick(cl.kind)) : undefined,
    missingSlots: (pick(cl.missing_slots, cl.missingSlots) as string[]) || [],
    labels: (cl.labels as Record<string, string>) || undefined,
    options: (cl.options as Clarification['options']) || undefined,
    prompt: String(m.content || ''),
    state: (pick(cl.state) as Clarification['state']) || 'pending',
    persisted: true,
    actionable: true,
  };
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** 归一化后端 usage 对象（兼容 snake_case / camelCase，忽略非法或空值）。 */
export function parseUsage(raw: unknown): MessageUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = num(pick(u.input_tokens, u.inputTokens, u.prompt_tokens));
  const outputTokens = num(pick(u.output_tokens, u.outputTokens, u.completion_tokens));
  const cachedTokens = num(pick(u.cached_tokens, u.cachedTokens));
  const ttftMs = num(pick(u.ttft_ms, u.ttftMs));
  const durationMs = num(pick(u.duration_ms, u.durationMs));
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedTokens === undefined
    && ttftMs === undefined
    && durationMs === undefined
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, cachedTokens, ttftMs, durationMs };
}

/**
 * 合并服务端消息与前端本地计时。
 *
 * 首字耗时（firstTokenMs）与完成耗时（durationMs）只存在于前端内存：
 * 服务端落库不保存这两个字段，任何一次「回拉历史并整体替换」的刷新
 * （事件落库、审批/追问回执、切会话回放）都会把它们抹掉。
 * 这里按 message_id 把本地值补回服务端消息，保证同一条回复的耗时指标稳定。
 */
export function mergeLocalTimings(prev: ChatMessage[], next: ChatMessage[]): ChatMessage[] {
  if (prev.length === 0) return next;
  const local = new Map<string, ChatMessage>();
  for (const m of prev) {
    if (m.firstTokenMs !== undefined || m.durationMs !== undefined) local.set(m.id, m);
  }
  if (local.size === 0) return next;
  return next.map((m) => {
    const old = local.get(m.id);
    if (!old) return m;
    return {
      ...m,
      firstTokenMs: m.firstTokenMs ?? old.firstTokenMs,
      durationMs: m.durationMs ?? old.durationMs,
    };
  });
}

/** 单条助手消息的耗时口径。 */
export interface MessageTiming {
  /** 首字耗时（ms）：优先本地实测，缺失时回退 created_at 差值。 */
  firstTokenMs?: number;
  /** 完成耗时（ms）：优先本地实测，缺失时回退 created_at 差值。 */
  durationMs?: number;
  /** 首字耗时是否为 created_at 差值推算（非实测首字延迟）。 */
  firstTokenEstimated: boolean;
  /** 完成耗时是否为 created_at 差值推算。 */
  durationEstimated: boolean;
}

function parseCreatedAt(value?: string): number | undefined {
  if (!value) return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : undefined;
}

/**
 * 计算每条助手消息的耗时口径。
 *
 * 优先使用前端本地实测（流式过程中记下的首字/完成耗时）；
 * 本地计时缺失时（例如刷新页面后回放历史），回退到「助手消息落库时刻 -
 * 对应用户提问消息落库时刻」的服务端口径差值，这样耗时指标不会因为
 * 重新加载而消失。
 *
 * 配对规则：优先按 reply_to_message_id 找到被回复的用户消息，
 * 找不到时退化为「列表中它前面最近的一条用户消息」。
 */
export function resolveMessageTimings(messages: ChatMessage[]): Map<string, MessageTiming> {
  const out = new Map<string, MessageTiming>();
  if (messages.length === 0) return out;

  const userAt = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const t = parseCreatedAt(m.createdAt);
    if (t !== undefined) userAt.set(m.id, t);
  }

  let lastUserAt: number | undefined;
  for (const m of messages) {
    if (m.role === 'user') {
      const t = parseCreatedAt(m.createdAt);
      if (t !== undefined) lastUserAt = t;
      continue;
    }
    if (m.role !== 'assistant') continue;

    const created = parseCreatedAt(m.createdAt);
    const base = (m.replyToMessageId ? userAt.get(m.replyToMessageId) : undefined) ?? lastUserAt;
    const diff = created !== undefined && base !== undefined ? Math.max(0, created - base) : undefined;

    const firstTokenEstimated = m.firstTokenMs === undefined;
    const durationEstimated = m.durationMs === undefined;
    const firstTokenMs = m.firstTokenMs ?? diff;
    const durationMs = m.durationMs ?? diff;
    if (firstTokenMs === undefined && durationMs === undefined) continue;

    out.set(m.id, { firstTokenMs, durationMs, firstTokenEstimated, durationEstimated });
  }
  return out;
}

/** 历史消息归一化：服务端已落库，卡片默认可操作。 */
export function normalizeMessages(serverMessages: unknown): ChatMessage[] {
  const list = (Array.isArray(serverMessages) ? serverMessages : []) as Array<Record<string, unknown>>;
  return list.map((m) => ({
    id: String(pick(m.id, m.message_id) ?? newId()),
    role: (pick(m.role) as ChatMessage['role']) || 'assistant',
    ...(m.kind ? { kind: String(m.kind) } : {}),
    content: String(m.content || ''),
    runId: String(pick(m.run_id, m.runId) ?? ''),
    parentRunId: String(pick(m.parent_run_id, m.parentRunId) ?? ''),
    parentMessageId: String(pick(m.parent_message_id) ?? ''),
    replyToMessageId: String(pick(m.reply_to_message_id) ?? ''),
    changeRecords: (m.change_records as Array<Record<string, unknown>>) || [],
    events: toInteractiveEvents(m.interactive_events || m.interactiveEvents),
    approval: toApproval(m),
    clarification: toClarification(m),
    status: String(pick(m.status) ?? ''),
    streaming: false,
    persisted: true,
    historical: true,
    createdAt: m.created_at as string | undefined,
    usage: parseUsage(m.usage),
    toolSteps: parseToolSteps(m.execution_trace),
  }));
}

/** 同步直回（sync）响应 → 助手消息。 */
export function assistantFromSyncData(data: Record<string, unknown>): ChatMessage {
  const output = (data.output as Record<string, unknown>) || {};
  const approvalBundle = (data.approval as Record<string, unknown>) || (output.approval as Record<string, unknown>) || null;
  const approvalId = pick(data.approval_id, approvalBundle?.approval_id);
  const needsApproval = data.status === 'needs_approval' || Boolean(approvalId);
  const askId = pick(data.ask_id);
  const needsClarification = Boolean(askId) || data.status === 'needs_clarification' || data.status === 'needs_confirmation';
  const rawEvents = data.interactive_events || output.interactive_events || [];
  const events = (Array.isArray(rawEvents) ? rawEvents : []).map((e) => {
    const ev = (e || {}) as Record<string, unknown>;
    return {
      eventId: String(pick(ev.event_id, ev.id) ?? ''),
      type: String(pick(ev.type) ?? 'event'),
      blocking: Boolean(ev.blocking),
      status: 'pending',
      payload: ev,
      persisted: true,
      actionable: true,
    } satisfies InteractiveEvent;
  });
  const reply = String(pick(data.reply, output.reply) ?? '');

  return {
    id: String(pick(data.message_id) ?? newId()),
    role: 'assistant',
    content: reply,
    runId: String(pick(data.run_id, data.runId) ?? ''),
    parentRunId: String(pick(data.parent_run_id) ?? ''),
    replyToMessageId: String(pick(data.reply_to_message_id) ?? ''),
    status: String(pick(data.status) ?? 'success'),
    events,
    approval: needsApproval ? {
      approvalId: String(approvalId ?? approvalBundle?.approval_id ?? ''),
      bundle: approvalBundle || {},
      argsHash: String(pick(approvalBundle?.args_hash, data.args_hash) ?? ''),
      toolOrIntent: String(pick(approvalBundle?.tool_or_intent) ?? ''),
      actionSnapshot: approvalBundle?.action_snapshot as Record<string, unknown> | undefined,
      persisted: true,
      actionable: true,
      state: 'pending',
    } : null,
    clarification: needsClarification ? {
      askId: String(askId ?? ''),
      kind: (data.clarification as Record<string, unknown> | undefined)?.kind
        ? String((data.clarification as Record<string, unknown>).kind)
        : (data.status === 'needs_confirmation' ? 'confirmation' : undefined),
      missingSlots: (pick(data.missing_slots) as string[]) || [],
      prompt: reply,
      persisted: true,
      actionable: true,
      state: 'pending',
    } : null,
    streaming: false,
    persisted: true,
    historical: false,
    createdAt: new Date().toISOString(),
    usage: parseUsage(data.usage),
    toolSteps: parseToolSteps(output.execution_trace ?? data.execution_trace),
  };
}

/** 流式占位消息：内容待增量填充。 */
export function assistantPlaceholder(data: Record<string, unknown>): ChatMessage {
  return {
    id: String(pick(data.message_id) ?? newId()),
    role: 'assistant',
    content: '',
    runId: String(pick(data.run_id) ?? ''),
    parentRunId: String(pick(data.parent_run_id) ?? ''),
    replyToMessageId: String(pick(data.reply_to_message_id) ?? ''),
    events: [],
    approval: null,
    clarification: null,
    status: String(pick(data.status) ?? ''),
    streaming: data.status === 'streaming',
    persisted: false,
    historical: false,
    createdAt: new Date().toISOString(),
  };
}

export function parseToolSteps(raw: unknown): ToolStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: ToolStep[] = [];
  for (const item of raw) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
    if (item.status !== 'completed' && item.status !== 'failed') continue;
    steps.push({
      name: item.name,
      parameters: Array.isArray(item.parameters)
        ? item.parameters.filter((key: unknown) => typeof key === 'string').slice(0, 16)
        : undefined,
      kind: typeof item.kind === 'string' ? item.kind : undefined,
      status: item.status,
      durationMs: num(item.duration_ms),
      resultBytes: num(item.result_bytes),
      resultCount: num(item.result_count),
    });
  }
  return steps;
}
