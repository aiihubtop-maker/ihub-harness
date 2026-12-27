import { invoke } from '@tauri-apps/api/core';
import type { CustomModelItem } from '@/lib/api/auth';
import type { DesktopScope } from '@/desktop/tools';
import { estimateInputTokens } from '@/desktop/mcp';
import { getLocalModelSecret } from '@/lib/localModels';
import { createSSEParser } from '@/lib/stream/sse';
import { readJson, writeJson } from '@/lib/storage';
import type { ChatMessage, MessageUsage, SessionSummary } from '@/lib/types';

const OFFLINE_SESSIONS_KEY = 'ihub.desktop.offline_sessions.v1';

export interface OfflineSessionRecord {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: ChatMessage[];
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type OpenAIChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

const COMPACT_PROMPT = [
  '请将以上对话历史压缩为一份简洁、准确、可直接用于续接对话的交接摘要。',
  '请用简体中文按以下要点组织（没有内容的项可省略）：',
  '1. 当前目标与背景',
  '2. 已确认的关键决策与结论',
  '3. 已完成的操作与重要结果',
  '4. 待办事项、约束条件与未解决问题',
  '要求：保留关键路径、文件名、参数、数值与代码标识符，去除寒暄和重复内容。',
].join('\n');

/**
 * 构建发送给模型的有效上下文：
 * - 若存在 `compact_summary` 锚点，则从最新一条摘要开始续接（完整历史仍保留在本地会话中）；
 * - 否则携带全部有效的 user/assistant 消息。
 */
export function buildOfflineContextMessages(messages: ChatMessage[]): OpenAIChatMessage[] {
  const lastCompactIdx = messages.map((m) => m.kind).lastIndexOf('compact_summary');
  const out: OpenAIChatMessage[] = [];
  let startIdx = 0;

  if (lastCompactIdx >= 0) {
    const summaryText = messages[lastCompactIdx]?.content?.trim() || '';
    if (summaryText) {
      out.push({
        role: 'system',
        content: `以下是此前对话的压缩摘要，请据此续接对话：\n\n${summaryText}`,
      });
    }
    startIdx = lastCompactIdx + 1;
  }

  for (let i = startIdx; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.kind === 'compact_summary') continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.status === 'error') continue;
    const content = m.content?.trim() || '';
    if (!content) continue;
    out.push({ role: m.role, content });
  }
  return out;
}

/** 估算离线有效上下文（最新压缩摘要之后 + 待发文本）的输入 Tokens。 */
export function estimateOfflineContextTokens(messages: ChatMessage[], extraText = ''): number {
  const ctx = buildOfflineContextMessages(messages);
  const historyTokens = ctx.reduce((sum, m) => sum + estimateInputTokens(m.content || ''), 0);
  return historyTokens + (extraText ? estimateInputTokens(extraText) : 0);
}

/** 创建一条本地压缩摘要锚点消息（格式与在线端 MessageList 渲染保持一致）。 */
export function createOfflineCompactSummaryMessage(summary: string, createdAt = new Date().toISOString()): ChatMessage {
  return {
    id: newOfflineId('offline_compact'),
    role: 'assistant',
    kind: 'compact_summary',
    content: summary.trim(),
    runId: newOfflineId('offline_r'),
    replyToMessageId: '',
    events: [],
    approval: null,
    clarification: null,
    status: 'completed',
    streaming: false,
    persisted: true,
    historical: false,
    createdAt,
  };
}

export interface SummarizeOfflineContextOptions {
  model: CustomModelItem;
  messages: ChatMessage[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/** 使用当前选中的本地 OpenAI 模型对有效上下文生成压缩摘要。 */
export async function summarizeOfflineContext({
  model,
  messages,
  signal,
  fetchImpl,
}: SummarizeOfflineContextOptions): Promise<string> {
  const contextMessages = buildOfflineContextMessages(messages);
  const hasTurn = contextMessages.some((m) => m.role === 'user' || m.role === 'assistant');
  if (!hasTurn) {
    throw new Error('当前没有可压缩的对话消息');
  }
  const result = await streamOpenAIChat({
    model,
    messages: [...contextMessages, { role: 'user', content: COMPACT_PROMPT }],
    signal,
    fetchImpl,
    onDelta: () => {},
  });
  const summary = result.content.trim();
  if (!summary) throw new Error('模型未返回有效的压缩摘要');
  return summary;
}

export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface StreamOpenAIChatOptions {
  model: CustomModelItem;
  messages: OpenAIChatMessage[];
  tools?: OpenAIToolDefinition[];
  thinkingLevel?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onDelta: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface StreamOpenAIChatResult {
  content: string;
  reasoning: string;
  toolCalls: OpenAIToolCall[];
  usage?: MessageUsage;
}

/** 经 Tauri 原生层执行离线本机工具调用，沿用原生层的权限与工作区保护。 */
export async function executeOfflineDesktopToolCall(
  toolCall: OpenAIToolCall,
  desktop: DesktopScope,
): Promise<{ ok: boolean; content: string; error?: string; durationMs: number }> {
  const startedAt = Date.now();
  const manifestItem = desktop.manifest?.find((t) => t.function.name === toolCall.function.name);
  let parsedArgs: Record<string, unknown> = {};
  if (toolCall.function.arguments?.trim()) {
    try {
      const val = JSON.parse(toolCall.function.arguments);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsedArgs = val as Record<string, unknown>;
      } else {
        return {
          ok: false,
          content: JSON.stringify({ error: '工具参数必须是 JSON 对象' }),
          error: '工具参数必须是 JSON 对象',
          durationMs: Date.now() - startedAt,
        };
      }
    } catch (err) {
      const msg = `工具参数 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`;
      return {
        ok: false,
        content: JSON.stringify({ error: msg }),
        error: msg,
        durationMs: Date.now() - startedAt,
      };
    }
  }
  const eventId = newOfflineId('offline_tc');
  const nativeCall: Record<string, unknown> = {
    event_key: 'desktop_tool',
    event_id: eventId,
    name: toolCall.function.name,
    arguments: parsedArgs,
    workspace: desktop.workspace,
    mode: desktop.mode,
    permission_mode: desktop.mode,
    tool_call_id: toolCall.id || eventId,
    ...(manifestItem?.metadata?.revision !== undefined ? { revision: manifestItem.metadata.revision } : {}),
  };
  try {
    const output = await invoke('local_execute', { call: nativeCall });
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? {});
    return { ok: true, content: text, durationMs: Date.now() - startedAt };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, content: JSON.stringify({ error: msg }), error: msg, durationMs: Date.now() - startedAt };
  }
}

/** 规范化 OpenAI 兼容聊天端点地址。 */
export function resolveOpenAIChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('模型未配置调用地址（Base URL）');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

function readSessionsRaw(): OfflineSessionRecord[] {
  const list = readJson<unknown>(OFFLINE_SESSIONS_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.filter((s): s is OfflineSessionRecord => Boolean(
    s && typeof s === 'object' && typeof (s as OfflineSessionRecord).id === 'string' && Array.isArray((s as OfflineSessionRecord).messages),
  ));
}

export function loadOfflineSessions(): OfflineSessionRecord[] {
  return readSessionsRaw().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

export function saveOfflineSessions(sessions: OfflineSessionRecord[]): void {
  writeJson(OFFLINE_SESSIONS_KEY, sessions);
}

export function toOfflineSessionSummaries(sessions: OfflineSessionRecord[]): SessionSummary[] {
  return sessions.map((s) => ({
    id: s.id,
    session_id: s.id,
    title: s.title,
    created_at: s.created_at,
    updated_at: s.updated_at,
  }));
}

export function newOfflineId(prefix = 'offline'): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return `${prefix}_${crypto.randomUUID()}`;
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function parseUsage(raw: unknown): MessageUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const input = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined;
  const output = typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined;
  const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : undefined;
  const cached = typeof details?.cached_tokens === 'number' ? details.cached_tokens : undefined;
  if (input === undefined && output === undefined && cached === undefined) return undefined;
  return { inputTokens: input, outputTokens: output, cachedTokens: cached };
}

function extractErrorMessage(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
    const msg = parsed?.error?.message || parsed?.message;
    if (msg) return `HTTP ${status}：${msg}`;
  } catch {
    // 非 JSON 错误体直接截断展示
  }
  const snippet = text.trim().slice(0, 200);
  return snippet ? `HTTP ${status}：${snippet}` : `HTTP ${status} 请求失败`;
}

/**
 * 离线模式直连 OpenAI 兼容 `/chat/completions` 接口（流式 SSE）。
 *
 * 直接使用浏览器/WebView 的 fetch，不经过后端 Gateway 或 `apiRequest`。
 */
export async function streamOpenAIChat({
  model,
  messages,
  tools,
  thinkingLevel,
  signal,
  fetchImpl = fetch,
  onDelta,
  onReasoningDelta,
}: StreamOpenAIChatOptions): Promise<StreamOpenAIChatResult> {
  if (model.provider !== 'openai') {
    throw new Error('离线模式当前仅支持 OpenAI 兼容协议，请在模型配置中选择 OpenAI');
  }
  const apiKey = getLocalModelSecret(model.id).trim();
  if (!apiKey) {
    throw new Error('当前本地模型未配置 API 密钥，请在「设置 → 模型配置」中填写');
  }
  const url = resolveOpenAIChatUrl(model.base_url);

  const body: Record<string, unknown> = {
    model: model.model_id,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
  }
  if (model.max_output_tokens && model.max_output_tokens > 0) {
    body.max_tokens = model.max_output_tokens;
  }
  if (model.temperature !== null && model.temperature !== undefined) {
    body.temperature = model.temperature;
  }
  if (model.top_p !== null && model.top_p !== undefined) {
    body.top_p = model.top_p;
  }
  if (model.thinking && thinkingLevel && thinkingLevel !== 'off') {
    body.reasoning_effort = thinkingLevel;
  }

  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new Error(`直连模型接口失败（可能是网络不可达或跨域 CORS 限制）：${err instanceof Error ? err.message : String(err)}`);
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(extractErrorMessage(errText, resp.status));
  }

  const contentType = resp.headers?.get?.('content-type') || '';
  if (!contentType.includes('text/event-stream') && resp.body === null) {
    const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    const choices = Array.isArray(json?.choices) ? json.choices : [];
    const first = (choices[0] || {}) as {
      message?: {
        content?: string;
        reasoning_content?: string;
        reasoning?: string;
        tool_calls?: OpenAIToolCall[];
      };
    };
    const text = String(first?.message?.content || '');
    const reasoning = String(first?.message?.reasoning_content || first?.message?.reasoning || '');
    const toolCalls = Array.isArray(first?.message?.tool_calls) ? first.message.tool_calls : [];
    if (reasoning) onReasoningDelta?.(reasoning);
    if (text) onDelta(text);
    return { content: text, reasoning, toolCalls, usage: parseUsage(json?.usage) };
  }

  if (!resp.body) {
    throw new Error('响应体为空，无法读取流式数据');
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const parseSSE = createSSEParser();
  let fullContent = '';
  let fullReasoning = '';
  const toolCallMap = new Map<number, OpenAIToolCall>();
  let usage: MessageUsage | undefined;
  let done = false;

  const consumeChunk = (chunkText: string) => {
    for (const ev of parseSSE(chunkText)) {
      if (typeof ev.data === 'string' && ev.data.trim() === '[DONE]') {
        done = true;
        return;
      }
      if (!ev.data || typeof ev.data !== 'object') continue;
      const obj = ev.data as Record<string, unknown>;
      const parsedUsage = parseUsage(obj.usage);
      if (parsedUsage) usage = parsedUsage;
      const choices = Array.isArray(obj.choices) ? obj.choices : [];
      const first = (choices[0] || {}) as {
        delta?: {
          content?: unknown;
          reasoning_content?: unknown;
          reasoning?: unknown;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      };
      const deltaObj = first?.delta;
      if (!deltaObj) continue;

      const reasoningDelta = typeof deltaObj.reasoning_content === 'string'
        ? deltaObj.reasoning_content
        : (typeof deltaObj.reasoning === 'string' ? deltaObj.reasoning : '');
      if (reasoningDelta) {
        fullReasoning += reasoningDelta;
        onReasoningDelta?.(reasoningDelta);
      }

      const delta = typeof deltaObj.content === 'string' ? deltaObj.content : '';
      if (delta) {
        fullContent += delta;
        onDelta(delta);
      }

      if (Array.isArray(deltaObj.tool_calls)) {
        for (const tc of deltaObj.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const prev = toolCallMap.get(idx) || {
            id: '',
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (typeof tc.id === 'string' && tc.id) prev.id += tc.id;
          if (typeof tc.function?.name === 'string' && tc.function.name) prev.function.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments) prev.function.arguments += tc.function.arguments;
          toolCallMap.set(idx, prev);
        }
      }
    }
  };

  while (!done) {
    const { value, done: streamDone } = await reader.read();
    if (streamDone) break;
    consumeChunk(decoder.decode(value, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail && !done) consumeChunk(tail);
  // 冲刷最后一个未带空行的块
  if (!done) consumeChunk('\n\n');

  const toolCalls = Array.from(toolCallMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc], i) => ({
      ...tc,
      id: tc.id || newOfflineId(`tc_${i}`),
    }))
    .filter((tc) => Boolean(tc.function.name));

  return { content: fullContent, reasoning: fullReasoning, toolCalls, usage };
}
