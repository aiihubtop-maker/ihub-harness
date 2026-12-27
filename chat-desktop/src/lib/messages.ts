import { newId } from '@/lib/api/client';
import type {
  Approval,
  ChatMessage,
  Clarification,
  InteractiveEvent,
  MessageUsage,
  ToolDisplayStatus,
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

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** 按「忽略大小写与下划线」读取字段，兼容 snake_case / camelCase / PascalCase。 */
function looseField(record: Record<string, unknown> | undefined, name: string): unknown {
  if (!record) return undefined;
  const target = name.replace(/_/g, '').toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.replace(/_/g, '').toLowerCase() === target && value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

function looseString(records: Array<Record<string, unknown> | undefined>, names: string[]): string | undefined {
  for (const record of records) {
    for (const name of names) {
      const value = looseField(record, name);
      if (typeof value === 'string' && value !== '') return value;
    }
  }
  return undefined;
}

const AI_REVIEW_DECISIONS = new Set(['allow', 'require_approval']);

/**
 * 提取 AI 审核对象：字段缺失或取值非法时 decision 归为 require_approval（转人工），绝不默认放行。
 */
function parseAIReview(raw: unknown): InteractiveEvent['aiReview'] | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const decisionRaw = looseField(record, 'decision');
  const decision = typeof decisionRaw === 'string' && AI_REVIEW_DECISIONS.has(decisionRaw)
    ? decisionRaw as 'allow' | 'require_approval'
    : 'require_approval';
  const reason = looseField(record, 'reason');
  const model = looseField(record, 'model');
  const usage = looseField(record, 'usage');
  return {
    decision,
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(typeof model === 'string' ? { model } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** 从事件顶层与 payload 两处提取策略决策相关字段（兼容大小写与下划线写法）。 */
function normalizeEventDecision(
  ev: Record<string, unknown>,
  payload: Record<string, unknown>,
): Pick<InteractiveEvent, 'action' | 'decisionSource' | 'policyVersion' | 'aiReview'> {
  const records = [ev, payload];
  const policyRaw = looseField(ev, 'policy_version') ?? looseField(payload, 'policy_version');
  const policyNumber = typeof policyRaw === 'number'
    ? policyRaw
    : typeof policyRaw === 'string' && policyRaw.trim() !== '' ? Number(policyRaw) : NaN;
  const policyVersion = Number.isInteger(policyNumber) && policyNumber >= 1 ? policyNumber : undefined;
  const aiReviewRaw = looseField(ev, 'ai_review') ?? looseField(payload, 'ai_review');
  return {
    action: looseString(records, ['action']),
    decisionSource: looseString(records, ['decision_source']),
    policyVersion,
    aiReview: parseAIReview(aiReviewRaw),
  };
}

/** 事件归一化信封：外层消息或流式信封携带的轮次与落库状态。 */
export interface InteractiveEventEnvelope {
  runId?: string;
  parentRunId?: string;
  persisted?: boolean;
  actionable?: boolean;
}

/** 事件状态优先级：重复 final/persisted/后台通知不得把已终态事件降级回 pending。 */
const EVENT_STATUS_RANK: Record<string, number> = {
  pending: 0,
  claiming: 1,
  submitting: 1,
  processing: 1,
  executing: 1,
  reporting: 2,
  pending_retry: 2,
  claim_failed: 2,
  succeeded: 3,
  success: 3,
  failed: 3,
  canceled: 3,
  cancelled: 3,
  expired: 3,
  claimed_elsewhere: 3,
  interrupted: 3,
};

function eventStatusRank(status: string): number {
  return EVENT_STATUS_RANK[(status || '').toLowerCase()] ?? 0;
}

/**
 * 归一化单条业务事件（实时与历史共用）。
 *
 * 外层消息/信封的 runId/parentRunId 写入事件，并从 payload 提取
 * tool_call_id、risk、duration_ms、args_hash 等桌面工具字段；
 * 已有字段保持不变，仅追加可选信息。
 */
export function normalizeInteractiveEvent(
  raw: unknown,
  envelope: InteractiveEventEnvelope = {},
): InteractiveEvent {
  const ev = asRecord(raw) || {};
  const payload = asRecord(ev.payload) || ev;
  const result = ev.result !== undefined ? ev.result : payload.result;
  const resultRecord = asRecord(result);
  const persisted = typeof ev.persisted === 'boolean' ? ev.persisted : (envelope.persisted ?? true);
  const actionable = typeof ev.actionable === 'boolean' ? ev.actionable : (envelope.actionable ?? true);
  const blockingRaw = ev.blocking !== undefined ? ev.blocking : payload.blocking;
  const decision = normalizeEventDecision(ev, payload);

  return {
    eventId: String(firstString(ev.event_id, ev.eventId, ev.id, payload.event_id, payload.eventId) ?? ''),
    type: String(firstString(ev.type, payload.type) ?? 'event'),
    title: firstString(ev.title, payload.title),
    blocking: Boolean(blockingRaw),
    status: String(firstString(ev.status, payload.status) ?? 'pending'),
    result,
    payload,
    persisted,
    actionable,
    // 外层消息/信封的轮次对事件归属具有权威性（重复通知/重放不得改写事件所属轮次）
    runId: firstString(envelope.runId, ev.run_id, ev.runId, payload.run_id, payload.runId),
    parentRunId: firstString(envelope.parentRunId, ev.parent_run_id, ev.parentRunId, payload.parent_run_id, payload.parentRunId),
    toolCallId: firstString(ev.tool_call_id, ev.toolCallId, payload.tool_call_id, payload.toolCallId),
    risk: firstString(ev.risk, payload.risk),
    durationMs: firstNumber(
      ev.duration_ms,
      ev.durationMs,
      payload.duration_ms,
      payload.durationMs,
      resultRecord?.duration_ms,
      resultRecord?.durationMs,
    ),
    argsHash: firstString(ev.args_hash, ev.argsHash, payload.args_hash, payload.argsHash),
    revision: firstString(ev.revision, payload.revision),
    manifestDigest: firstString(ev.manifest_digest, ev.manifestDigest, payload.manifest_digest, payload.manifestDigest),
    operationId: firstString(ev.operation_id, ev.operationId, payload.operation_id, payload.operationId),
    action: decision.action,
    decisionSource: decision.decisionSource,
    policyVersion: decision.policyVersion,
    aiReview: decision.aiReview,
  };
}

/** 同一 event_id 的重复事件合并：保留更高优先级状态、结果与补充字段。 */
function mergeInteractiveEvent(a: InteractiveEvent, b: InteractiveEvent): InteractiveEvent {
  const rankA = eventStatusRank(a.status);
  const rankB = eventStatusRank(b.status);
  const primary = rankB > rankA ? b : a;
  const secondary = primary === a ? b : a;
  const result = primary.result !== undefined ? primary.result : secondary.result;
  return {
    eventId: a.eventId || b.eventId,
    type: primary.type || secondary.type,
    title: firstString(primary.title, secondary.title),
    blocking: Boolean(a.blocking || b.blocking),
    status: primary.status || secondary.status,
    result,
    payload: { ...secondary.payload, ...primary.payload },
    persisted: Boolean(a.persisted || b.persisted),
    actionable: Boolean(a.actionable || b.actionable),
    runId: firstString(primary.runId, secondary.runId),
    parentRunId: firstString(primary.parentRunId, secondary.parentRunId),
    toolCallId: firstString(primary.toolCallId, secondary.toolCallId),
    risk: firstString(primary.risk, secondary.risk),
    durationMs: primary.durationMs ?? secondary.durationMs,
    argsHash: firstString(primary.argsHash, secondary.argsHash),
    revision: firstString(primary.revision, secondary.revision),
    manifestDigest: firstString(primary.manifestDigest, secondary.manifestDigest),
    operationId: firstString(primary.operationId, secondary.operationId),
    action: firstString(primary.action, secondary.action),
    decisionSource: firstString(primary.decisionSource, secondary.decisionSource),
    policyVersion: primary.policyVersion ?? secondary.policyVersion,
    aiReview: primary.aiReview ?? secondary.aiReview,
  };
}

function dedupeInteractiveEvents(list: InteractiveEvent[]): InteractiveEvent[] {
  const out: InteractiveEvent[] = [];
  const index = new Map<string, number>();
  for (const ev of list) {
    const key = ev.eventId || `__anonymous_${out.length}`;
    const existing = index.get(key);
    if (existing !== undefined) {
      out[existing] = mergeInteractiveEvent(out[existing], ev);
    } else {
      index.set(key, out.length);
      out.push(ev);
    }
  }
  return out;
}

/**
 * 归一化并去重事件列表：实时与历史使用同一套规则。
 * 同一 event_id 只保留一条（合并为最新/更高优先级状态），避免重复计数。
 */
export function normalizeInteractiveEvents(
  raw: unknown,
  envelope: InteractiveEventEnvelope = {},
): InteractiveEvent[] {
  const list = Array.isArray(raw) ? raw : [];
  return dedupeInteractiveEvents(list.map((item) => normalizeInteractiveEvent(item, envelope)));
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
  return list.map((m) => {
    const runId = String(pick(m.run_id, m.runId) ?? '');
    const parentRunId = String(pick(m.parent_run_id, m.parentRunId) ?? '');
    return {
      id: String(pick(m.id, m.message_id) ?? newId()),
      role: (pick(m.role) as ChatMessage['role']) || 'assistant',
      ...(m.kind ? { kind: String(m.kind) } : {}),
      content: String(m.content || ''),
      runId,
      parentRunId,
      parentMessageId: String(pick(m.parent_message_id) ?? ''),
      replyToMessageId: String(pick(m.reply_to_message_id) ?? ''),
      changeRecords: (m.change_records as Array<Record<string, unknown>>) || [],
      events: normalizeInteractiveEvents(m.interactive_events || m.interactiveEvents, { runId, parentRunId }),
      approval: toApproval(m),
      clarification: toClarification(m),
      status: String(pick(m.status) ?? ''),
      streaming: false,
      persisted: true,
      historical: true,
      createdAt: m.created_at as string | undefined,
      usage: parseUsage(m.usage),
      toolSteps: parseToolSteps(m.execution_trace),
    };
  });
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
  const runId = String(pick(data.run_id, data.runId) ?? '');
  const parentRunId = String(pick(data.parent_run_id, data.parentRunId) ?? '');
  const events = normalizeInteractiveEvents(rawEvents, { runId, parentRunId, persisted: true, actionable: true });
  const reply = String(pick(data.reply, output.reply) ?? '');

  return {
    id: String(pick(data.message_id) ?? newId()),
    role: 'assistant',
    content: reply,
    runId,
    parentRunId,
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
    const toolCallId = firstString(item.tool_call_id, item.toolCallId);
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
      ...(toolCallId ? { toolCallId } : {}),
    });
  }
  return steps;
}

/** 桌面工具事件判定：按事件负载与类型识别，不依赖展示文案。 */
export function isDesktopToolEvent(ev: InteractiveEvent): boolean {
  const payload = ev?.payload || {};
  return payload.event_key === 'desktop_tool' || ev?.type === 'desktop_tool';
}

const DESKTOP_APPROVAL_TOOLS = new Set(['write_file', 'edit_file', 'execute_command', 'stop_command']);

function desktopEventName(ev: InteractiveEvent): string {
  const payload = ev?.payload || {};
  return firstString(payload.name, payload.title, ev?.title) ?? '';
}

function desktopEventRisk(ev: InteractiveEvent): string | undefined {
  return firstString(ev.risk, ev?.payload?.risk);
}

/** 事件是否需要审批：v2 按 risk，v1 回退到服务端工具名规则（与 desktop/tools 一致）。 */
export function desktopEventRequiresApproval(ev: InteractiveEvent): boolean {
  const risk = desktopEventRisk(ev);
  if (risk !== undefined) return risk !== 'read';
  return DESKTOP_APPROVAL_TOOLS.has(desktopEventName(ev));
}

function desktopEventArgs(ev: InteractiveEvent): Record<string, unknown> | undefined {
  const payload = ev?.payload || {};
  const direct = asRecord(payload.arguments) || asRecord(payload.args);
  if (direct) return direct;
  const raw = payload.arguments ?? payload.args;
  if (typeof raw === 'string') {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function desktopEventWorkspace(ev: InteractiveEvent): string | undefined {
  const payload = ev?.payload || {};
  return firstString(payload.workspace);
}

/**
 * 归一化事件的展示状态（合并事件状态、实时状态覆盖与回执结果）。
 * - 结果带 unknown=true 统一归为 unknown；
 * - 结果 ok=false 视为失败；
 * - 读工具 pending 为待执行，写/执行工具 pending 为待审批。
 */
export function resolveEventDisplayStatus(ev: InteractiveEvent, stateOverride?: string): ToolDisplayStatus {
  let status = (ev.status || 'pending').toLowerCase();
  if (stateOverride) {
    const override = stateOverride.toLowerCase();
    if (eventStatusRank(override) >= eventStatusRank(status)) status = override;
  }
  const result = asRecord(ev.result);
  const unknown = result?.unknown === true;
  const okFalse = result?.ok === false;
  switch (status) {
    case 'claiming':
    case 'submitting':
    case 'processing':
    case 'executing':
      return 'executing';
    case 'reporting':
      return 'reporting';
    case 'pending_retry':
      return 'pending_retry';
    case 'succeeded':
    case 'success':
      if (unknown) return 'unknown';
      return okFalse ? 'failed' : 'completed';
    case 'failed':
      return unknown ? 'unknown' : 'failed';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    case 'expired':
      return 'expired';
    case 'claimed_elsewhere':
      return 'claimed_elsewhere';
    case 'interrupted':
      return 'interrupted';
    case 'claim_failed':
      return 'failed';
    default:
      if (unknown) return 'unknown';
      return desktopEventRequiresApproval(ev) ? 'pending_approval' : 'pending';
  }
}

function legacyStatusFromDisplay(display: ToolDisplayStatus): ToolStep['status'] {
  if (display === 'completed') return 'completed';
  if (display === 'failed' || display === 'unknown' || display === 'claimed_elsewhere') return 'failed';
  if (display === 'canceled' || display === 'expired' || display === 'interrupted') return 'interrupted';
  return 'started';
}

function stringifyBounded(value: unknown, limit = 800): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function formatResultSummary(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result === 'string') return stringifyBounded(result);
  if (typeof result !== 'object') return String(result);
  const record = result as Record<string, unknown>;
  if (record.unknown === true) return undefined;
  if (record.ok === false) return undefined;
  if (record.ok === true) {
    if (record.data === undefined || record.data === null) return '执行成功';
    return stringifyBounded(record.data);
  }
  return stringifyBounded(record);
}

function resultError(result: unknown): string | undefined {
  const record = asRecord(result);
  return typeof record?.error === 'string' && record.error.trim() ? record.error : undefined;
}

function deriveToolTarget(
  name: string,
  args: Record<string, unknown> | undefined,
  workspace?: string,
): string | undefined {
  if (args) {
    const keys = name.startsWith('search')
      ? ['query', 'pattern', 'path', 'file_path', 'dir', 'directory', 'cwd', 'workspace', 'target']
      : name.includes('command')
        ? ['command', 'cwd', 'workspace', 'target', 'path']
        : ['path', 'file_path', 'file', 'dir', 'directory', 'cwd', 'workspace', 'target', 'pattern', 'query', 'command'];
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) return value;
      if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value.join(', ');
    }
  }
  return workspace;
}

function buildStepFromEvent(ev: InteractiveEvent, stateOverride?: string): ToolStep {
  const payload = ev.payload || {};
  const displayStatus = resolveEventDisplayStatus(ev, stateOverride);
  const args = desktopEventArgs(ev);
  const name = desktopEventName(ev) || ev.title || 'desktop_tool';
  const workspace = desktopEventWorkspace(ev);
  const result = asRecord(ev.result);
  const error = resultError(ev.result)
    ?? (displayStatus === 'unknown' ? '执行结果未知，请人工核对' : undefined);
  return {
    name,
    kind: 'desktop',
    status: legacyStatusFromDisplay(displayStatus),
    displayStatus,
    parameters: args ? Object.keys(args).slice(0, 16) : undefined,
    target: deriveToolTarget(name, args, workspace),
    args,
    durationMs: ev.durationMs,
    resultSummary: formatResultSummary(ev.result),
    truncated: result?.truncated === true,
    resultUnknown: result?.unknown === true,
    error,
    risk: desktopEventRisk(ev),
    toolCallId: ev.toolCallId,
    eventId: ev.eventId,
    persisted: ev.persisted,
    actionable: ev.actionable,
    workspace,
    permissionMode: firstString(payload.permission_mode, payload.mode),
    revision: ev.revision ?? firstString(payload.revision),
    manifestDigest: ev.manifestDigest ?? firstString(payload.manifest_digest, payload.manifestDigest),
    execution: firstString(payload.execution),
    operationId: ev.operationId,
  };
}

function mergeTraceAndEvent(step: ToolStep, ev: InteractiveEvent, stateOverride?: string): ToolStep {
  const fromEvent = buildStepFromEvent(ev, stateOverride);
  return {
    ...step,
    ...fromEvent,
    name: step.name || fromEvent.name,
    kind: step.kind || 'desktop',
    parameters: step.parameters?.length ? step.parameters : fromEvent.parameters,
    durationMs: ev.durationMs ?? step.durationMs,
    resultBytes: step.resultBytes,
    resultCount: step.resultCount,
    toolCallId: fromEvent.toolCallId ?? step.toolCallId,
  };
}

function traceOnlyStep(step: ToolStep): ToolStep {
  const displayStatus: ToolDisplayStatus | undefined = step.status === 'completed'
    ? 'completed'
    : step.status === 'failed'
      ? 'failed'
      : step.status === 'interrupted'
        ? 'interrupted'
        : undefined;
  return displayStatus ? { ...step, displayStatus } : { ...step };
}

function stepFingerprint(step: ToolStep): string {
  return [
    step.name,
    step.kind || '',
    step.status,
    step.durationMs ?? '',
    step.resultBytes ?? '',
    step.resultCount ?? '',
    (step.parameters || []).join(','),
  ].join('|');
}

function isTracePrefix(prefix: ToolStep[], full: ToolStep[]): boolean {
  if (prefix.length > full.length) return false;
  return prefix.every((step, index) => stepFingerprint(step) === stepFingerprint(full[index]));
}

/** 恢复轮次的轨迹是父轨迹的延续：优先保留完整（更长）的一份，不重复累计。 */
function mergeTraceLists(traces: ToolStep[][]): ToolStep[] {
  let out: ToolStep[] = [];
  for (const trace of traces) {
    if (trace.length === 0) continue;
    if (out.length === 0) {
      out = [...trace];
      continue;
    }
    if (isTracePrefix(out, trace)) {
      out = [...trace];
      continue;
    }
    if (isTracePrefix(trace, out)) continue;
    out = [...out, ...trace];
  }
  return out;
}

function isDesktopTraceStep(step: ToolStep, desktopNames: string[]): boolean {
  if (step.kind === 'desktop') return true;
  if (step.kind) return false;
  // 轨迹未声明 kind 时，仅按与桌面事件同名的步骤匹配（Platform 已禁止本地与云端工具重名）。
  return desktopNames.includes(step.name);
}

/** 同一轮工具记录的归并结果（派生展示数据，不修改原始消息与事件）。 */
export interface ToolTurn {
  /** 归并键：有 runId 时为根轮次，否则回退到消息 ID。 */
  key: string;
  rootRunId: string;
  /** 本轮关联的助手消息 ID（按消息顺序）。 */
  messageIds: string[];
  /** 承载合并后工具记录的消息（本轮最后一条消息，通常为最终回答或当前挂起消息）。 */
  hostMessageId: string;
  /** 按实际执行顺序排列的调用记录（完整轨迹为顺序来源，事件仅补充细节）。 */
  steps: ToolStep[];
  /** 去重后的桌面工具事件。 */
  events: InteractiveEvent[];
  hasDesktopTool: boolean;
  active: boolean;
  succeeded: boolean;
  reporting: boolean;
  pending: boolean;
}

export interface MergeToolTurnsOptions {
  /** eventId -> 实时客户端状态（认领/执行/回传/成功等），用于覆盖展示状态。 */
  pendingStates?: Record<string, string>;
}

/**
 * 同轮工具记录归并（§6.5）。
 *
 * 以根轮次分组，沿 parent_run_id 串联多个恢复轮次；事件按 event_id 去重；
 * execution_trace 已包含相同调用时以完整轨迹为顺序来源，关联事件只补细节；
 * 优先按 tool_call_id 匹配，轨迹缺少该字段时按顺序与工具名逐项匹配；
 * 无法可靠匹配时保留事件详情，不把不同调用合并。连续同名调用仍逐项计数。
 */
export function mergeToolTurns(
  messages: ChatMessage[],
  options: MergeToolTurnsOptions = {},
): ToolTurn[] {
  const pendingStates = options.pendingStates || {};
  const normalizedEvents = messages.map((m) => normalizeInteractiveEvents(m.events || [], {
    runId: m.runId || undefined,
    parentRunId: m.parentRunId || undefined,
  }));

  const parentOf = new Map<string, string>();
  messages.forEach((m, index) => {
    if (m.role !== 'assistant') return;
    if (m.runId && m.parentRunId && m.runId !== m.parentRunId) parentOf.set(m.runId, m.parentRunId);
    for (const ev of normalizedEvents[index]) {
      if (ev.runId && ev.parentRunId && ev.runId !== ev.parentRunId && !parentOf.has(ev.runId)) {
        parentOf.set(ev.runId, ev.parentRunId);
      }
    }
  });

  const rootCache = new Map<string, string>();
  const rootOf = (runId: string): string => {
    if (!runId) return '';
    const cached = rootCache.get(runId);
    if (cached !== undefined) return cached;
    let current = runId;
    const seen = new Set<string>([current]);
    while (parentOf.has(current)) {
      const parent = parentOf.get(current) || '';
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      current = parent;
    }
    rootCache.set(runId, current);
    return current;
  };

  interface GroupEntry { msg: ChatMessage; events: InteractiveEvent[] }
  interface Group { key: string; rootRunId: string; entries: GroupEntry[] }

  const groups = new Map<string, Group>();
  messages.forEach((msg, index) => {
    if (msg.role !== 'assistant') return;
    const events = normalizedEvents[index];
    const hasDesktopEvent = events.some(isDesktopToolEvent);
    const hasTrace = Array.isArray(msg.toolSteps) && msg.toolSteps.length > 0;
    if (!hasDesktopEvent && !hasTrace) return;
    const eventRunId = events.find((ev) => ev.runId)?.runId;
    const runId = msg.runId || eventRunId || '';
    const root = runId ? rootOf(runId) : '';
    const key = root ? `run:${root}` : `msg:${msg.id}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, rootRunId: root, entries: [] };
      groups.set(key, group);
    }
    group.entries.push({ msg, events });
  });

  const turns: ToolTurn[] = [];
  for (const group of groups.values()) {
    const rawToolEvents: InteractiveEvent[] = [];
    for (const entry of group.entries) {
      for (const ev of entry.events) {
        if (isDesktopToolEvent(ev)) rawToolEvents.push(ev);
      }
    }
    const toolEvents = dedupeInteractiveEvents(rawToolEvents);
    const traces = group.entries
      .map((entry) => entry.msg.toolSteps)
      .filter((trace): trace is ToolStep[] => Array.isArray(trace) && trace.length > 0);
    const trace = mergeTraceLists(traces);
    const desktopNames = toolEvents.map(desktopEventName).filter(Boolean);

    const candidateStepIdx: number[] = [];
    trace.forEach((step, index) => {
      if (isDesktopTraceStep(step, desktopNames)) candidateStepIdx.push(index);
    });

    const matched = new Map<number, InteractiveEvent>();
    const matchedEventIdx = new Set<number>();

    // 1) 优先按 tool_call_id 匹配（在同一根轮次范围内）。
    toolEvents.forEach((ev, eventIndex) => {
      const id = ev.toolCallId;
      if (!id) return;
      for (const stepIndex of candidateStepIdx) {
        if (matched.has(stepIndex)) continue;
        if (trace[stepIndex].toolCallId === id) {
          matched.set(stepIndex, ev);
          matchedEventIdx.add(eventIndex);
          break;
        }
      }
    });

    // 2) 轨迹缺少 tool_call_id 时，按轨迹顺序与工具名逐项匹配索引的事件。
    for (const stepIndex of candidateStepIdx) {
      if (matched.has(stepIndex)) continue;
      if (trace[stepIndex].toolCallId) continue;
      const name = trace[stepIndex].name;
      for (let eventIndex = 0; eventIndex < toolEvents.length; eventIndex += 1) {
        if (matchedEventIdx.has(eventIndex)) continue;
        if (desktopEventName(toolEvents[eventIndex]) !== name) continue;
        matched.set(stepIndex, toolEvents[eventIndex]);
        matchedEventIdx.add(eventIndex);
        break;
      }
    }

    const steps: ToolStep[] = trace.map((step, stepIndex) => {
      const ev = matched.get(stepIndex);
      return ev ? mergeTraceAndEvent(step, ev, pendingStates[ev.eventId]) : traceOnlyStep(step);
    });
    for (let eventIndex = 0; eventIndex < toolEvents.length; eventIndex += 1) {
      if (matchedEventIdx.has(eventIndex)) continue;
      const ev = toolEvents[eventIndex];
      steps.push(buildStepFromEvent(ev, pendingStates[ev.eventId]));
    }

    const statuses = steps.map((step): ToolDisplayStatus => {
      if (step.displayStatus) return step.displayStatus;
      if (step.status === 'completed') return 'completed';
      if (step.status === 'failed') return step.resultUnknown ? 'unknown' : 'failed';
      if (step.status === 'interrupted') return 'interrupted';
      return 'executing';
    });
    const active = statuses.some((status) => (
      status === 'pending'
      || status === 'pending_approval'
      || status === 'executing'
      || status === 'reporting'
      || status === 'pending_retry'
    ));

    turns.push({
      key: group.key,
      rootRunId: group.rootRunId,
      messageIds: group.entries.map((entry) => entry.msg.id),
      hostMessageId: group.entries[group.entries.length - 1].msg.id,
      steps,
      events: toolEvents,
      hasDesktopTool: toolEvents.length > 0 || candidateStepIdx.length > 0,
      active,
      succeeded: statuses.length > 0 && statuses.every((status) => status === 'completed'),
      reporting: statuses.some((status) => status === 'reporting'),
      pending: active,
    });
  }
  return turns;
}

/** Platform 在挂起等待桌面工具时返回的占位文案。 */
const PLATFORM_TOOL_PLACEHOLDERS = new Set(['等待桌面工具执行']);

export function isPlatformToolPlaceholder(content: string): boolean {
  return PLATFORM_TOOL_PLACEHOLDERS.has((content || '').trim());
}

/**
 * 判断消息是否为纯工具中间消息（按事件类型/状态识别，不依赖文案）。
 * 桌面工具挂起事件只会出现在挂起轮次的中间消息上，最终回答承载执行轨迹。
 */
export function isToolIntermediateMessage(msg: ChatMessage): boolean {
  if (msg.role !== 'assistant') return false;
  if ((msg.events || []).some(isDesktopToolEvent)) return true;
  return msg.status === 'needs_client_execution';
}
