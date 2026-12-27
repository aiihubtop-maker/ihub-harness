/**
 * 平台共享类型定义。
 *
 * 与 Gateway / Streamer 的契约保持一致：服务端字段多为 snake_case，
 * 前端归一化模型使用 camelCase，二者转换集中在 lib/api 与 lib/stream。
 */

/** 统一响应包络：code === 0 表示成功。 */
export interface ApiEnvelope<T = unknown> {
  code: number;
  message?: string;
  data?: T;
  request_id?: string;
  /** 由 apiRequest 附加的 HTTP 状态码。 */
  __httpStatus?: number;
}

/** 运行期配置：桌面/移动宿主通过 window.__IHUB_CONFIG__ 注入绝对地址。 */
export interface RuntimeConfig {
  apiBase: string;
  streamerBase: string;
  fetchImpl: typeof fetch | null;
  EventSourceImpl: typeof EventSource | null;
}

/** 宿主注入的原始配置（字段均为可选）。 */
export type RuntimeConfigInput = Partial<RuntimeConfig> & { EventSource?: typeof EventSource };

/** 本地存储隔离域：同一用户下的进度与待补报互不串扰。 */
export interface Scope {
  userKey: string;
}

/** 会话列表项。 */
export interface SessionSummary {
  session_id?: string;
  id?: string;
  title?: string;
  updated_at?: string;
  created_at?: string;
  [key: string]: unknown;
}

/** 归一化后的前端业务事件。 */
export interface InteractiveEvent {
  eventId: string;
  type: string;
  title?: string;
  blocking: boolean;
  status: string;
  result?: unknown;
  payload: Record<string, unknown>;
  /** DM 事务落库确认后才可点击。 */
  persisted: boolean;
  actionable: boolean;
  /** 所属轮次（实时事件由信封/消息补齐，历史事件来自落库字段）。 */
  runId?: string;
  /** 父轮次：恢复轮次沿父链归并到根轮次。 */
  parentRunId?: string;
  /** 桌面工具原始调用 ID（v2 优先按它匹配轨迹）。 */
  toolCallId?: string;
  /** 工具风险类别：read | write | execute。 */
  risk?: string;
  /** 实际执行耗时（ms），优先取回执结果中的 duration_ms。 */
  durationMs?: number;
  /** 写操作/执行审批的参数摘要。 */
  argsHash?: string;
  /** 工具版本与冻结清单摘要（仅调试详情展示）。 */
  revision?: string;
  manifestDigest?: string;
  /** 稳定操作 ID：标识实际工具操作。 */
  operationId?: string;
  /** 策略版本 2 下由 DM 确定的动作：auto | approve | reject。 */
  action?: string;
  /** DM 决策来源：mode_preauthorized | ai_review | user_approval_required | policy_denied。 */
  decisionSource?: string;
  /** 冻结策略版本：2 为新策略，缺省或 1 为旧策略。 */
  policyVersion?: number;
  /** AI 审核结论与依据（仅 decision_source=ai_review 时提供）；未知 decision 一律视为 require_approval。 */
  aiReview?: {
    decision?: 'allow' | 'require_approval';
    reason?: string;
    model?: string;
    usage?: unknown;
    [key: string]: unknown;
  };
}

/** 审批卡片状态机。 */
export type ApprovalState =
  | 'pending'
  | 'waiting_confirm'
  | 'submitting'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'expired';

export interface Approval {
  approvalId: string;
  bundle: Record<string, unknown>;
  /** 审批参数指纹，approve 必填且服务端会强制比对。 */
  argsHash: string;
  toolOrIntent: string;
  actionSnapshot?: Record<string, unknown>;
  state: ApprovalState;
  persisted: boolean;
  actionable: boolean;
}

/** 缺参追问卡片。 */
export interface Clarification {
  askId: string;
  kind?: string;
  missingSlots: string[];
  labels?: Record<string, string>;
  options?: Array<string | { label?: string; value?: string }>;
  prompt: string;
  state: 'pending' | 'submitting' | 'answered' | 'superseded';
  persisted: boolean;
  actionable: boolean;
}

export type MessageRole = 'user' | 'assistant';

/** 模型执行用量与性能指标（由 agent-platform 采集经 usage 透传并由 DM 落库）。 */
export interface MessageUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  ttftMs?: number;
  durationMs?: number;
}

/** 归一化后的会话消息。 */
export interface ChatMessage {
  id: string;
  role: MessageRole;
  kind?: string;
  content: string;
  runId: string;
  parentRunId?: string;
  parentMessageId?: string;
  replyToMessageId: string;
  changeRecords?: Array<Record<string, unknown>>;
  events: InteractiveEvent[];
  approval: Approval | null;
  clarification: Clarification | null;
  status: string;
  error?: string;
  /** 正在接收流式增量。 */
  streaming: boolean;
  /** DM 已落库确认，可操作卡片此时才解锁。 */
  persisted: boolean;
  /** 来自历史回放：绝不自动执行。 */
  historical: boolean;
  /** 由后台任务通知写入：只更新会话内容，不触发横幅与桌面系统通知。 */
  fromBackgroundNotify?: boolean;
  createdAt?: string;
  /** 前端计算的发送开始时间戳（ms）。 */
  startedAtMs?: number;
  /** 前端计算的首字返回耗时（ms）。 */
  firstTokenMs?: number;
  /** 前端计算的最终包完成耗时（ms）。 */
  durationMs?: number;
  /** 后端上报的模型用量与性能指标。 */
  usage?: MessageUsage;
  toolSteps?: ToolStep[];
  /** 离线模式本地记录本轮 @ 指定的本机 MCP 服务 ID，用于重新生成时按需恢复。 */
  localMcpIds?: string[];
}

/** 回复模式（对应后端三态返回）。 */
export type ResponseMode = 'auto' | 'sync' | 'stream' | 'background';

/** 登录方式。 */
export type LoginMethod = 'password' | 'email_code';

/** 登录/注册表单。 */
export interface AuthForm {
  username: string;
  email: string;
  password: string;
  emailCode: string;
}

/**
 * 对话模式（历史保留类型）：Planner 服务已下线，后端默认且仅路由 master_agent，
 * normal/master 模式切换不再存在。
 */
export type ChatMode = 'normal' | 'master';

/** 当前用户信息。 */
export interface AuthUser {
  user_id?: string;
  username?: string;
  email?: string;
  name?: string;
  plan?: string;
  roles?: string[];
  features?: string[];
  [key: string]: unknown;
}

/** kind=action 的动作负载：审批/拒绝/取消/追问/前端事件统一走该结构。 */
export type ChatActionPayload = {
  type: string;
  target_id?: string;
  args_hash?: string;
  payload?: unknown;
};

/** 认证相关响应体。 */
export interface AuthData {
  token?: string;
  session_token?: string;
  session?: { token?: string };
  user?: AuthUser;
  status?: string;
  application_id?: string;
  [key: string]: unknown;
}

/** 会话列表响应体。 */
export interface SessionsData {
  sessions?: SessionSummary[];
  list?: SessionSummary[];
  [key: string]: unknown;
}

/** 历史消息响应体。 */
export interface MessagesData {
  messages?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

/** Streamer 推送的原始事件体。 */
export interface RawStreamEvent {
  event_id?: string;
  eventId?: string;
  EventID?: string;
  run_id?: string;
  runId?: string;
  RunID?: string;
  parent_run_id?: string;
  parentRunId?: string;
  ParentRunID?: string;
  message_id?: string;
  messageId?: string;
  MessageID?: string;
  session_id?: string;
  sessionId?: string;
  SessionID?: string;
  phase?: string;
  Phase?: string;
  type?: string;
  Type?: string;
  seq?: number;
  Seq?: number;
  payload?: unknown;
  Payload?: unknown;
  [key: string]: unknown;
}

/** 归一化后的流式事件。 */
export interface StreamEvent {
  eventId: string;
  runId: string;
  parentRunId: string;
  messageId: string;
  sessionId: string;
  /** delta | final | 空。 */
  phase: string;
  /** persisted | final | delta | 其他。 */
  type: string;
  seq: number;
  payload: Record<string, unknown>;
  raw: RawStreamEvent;
}

/** 流连接状态。 */
export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'connecting_user';

/** 前端业务事件状态机。 */
export type ClientEventState =
  | 'claiming'
  | 'executing'
  | 'reporting'
  | 'succeeded'
  | 'pending_retry'
  | 'claimed_elsewhere'
  | 'claim_failed';

/** 按 run 记录的本地产出进度，用于断线续传。 */
export interface RunProgress {
  runId: string;
  lastSeq: number;
  received: Record<string, boolean>;
  events: RawStreamEvent[];
  updatedAt: number;
}

/** 工具调用归一化后的展示状态（覆盖事件、回执与实时状态）。 */
export type ToolDisplayStatus =
  | 'pending'
  | 'pending_approval'
  | 'executing'
  | 'reporting'
  | 'pending_retry'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'canceled'
  | 'expired'
  | 'claimed_elsewhere'
  | 'interrupted';

export interface ToolStep {
  parameters?: string[];
  name: string;
  kind?: string;
  status: 'started' | 'completed' | 'failed' | 'interrupted';
  durationMs?: number;
  resultBytes?: number;
  resultCount?: number;
  /** 合并事件/轨迹后得到的展示状态；缺省时由 status/streaming 推导。 */
  displayStatus?: ToolDisplayStatus;
  /** 桌面工具调用 ID（用于跨事件与轨迹关联）。 */
  toolCallId?: string;
  /** 关联的桌面工具事件 ID。 */
  eventId?: string;
  /** 实际目录或调用目标（如工作区/路径/命令）。 */
  target?: string;
  /** 已解析的调用参数（展示时只显示参数名脱敏）。 */
  args?: Record<string, unknown>;
  /** 执行结果摘要（成功返回数据、失败原因或未知提示）。 */
  resultSummary?: string;
  /** 结果被截断。 */
  truncated?: boolean;
  /** 执行结果未知（需人工核对，不自动重试）。 */
  resultUnknown?: boolean;
  /** 错误说明。 */
  error?: string;
  /** 风险类别。 */
  risk?: string;
  persisted?: boolean;
  actionable?: boolean;
  workspace?: string;
  permissionMode?: string;
  revision?: string;
  manifestDigest?: string;
  execution?: string;
  operationId?: string;
}
