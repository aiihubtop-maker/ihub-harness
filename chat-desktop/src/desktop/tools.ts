import { invoke } from '@tauri-apps/api/core';
import { isDesktopHost } from './host';

export type DesktopRisk = 'read' | 'write' | 'execute';

/** 原生注册表项：由 Tauri `local_registry` 返回，界面据此生成开关与当轮清单。 */
export interface DesktopRegistryTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: DesktopRisk;
  execution: string;
  revision: string;
  supported_modes: string[];
}

/** v2 协议中的函数工具声明（metadata 不下发给模型，但随清单提交）。 */
export interface DesktopManifestTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
  metadata: {
    execution: string;
    risk: DesktopRisk;
    revision: string;
  };
}

export type Settings = { roots: string[]; full_access: boolean; tools: string[] };

/** 原生层返回的权限快照：活动模式由原生进程持有，不持久化。 */
export type DesktopAccessState = {
  active_mode: string;
  full_access: boolean;
  default_workspace: string;
  default_workspace_error: string;
};

const ACCESS_MODES = ['write_approval', 'auto_review', 'full_access'];

function normalizeAccessState(raw: unknown): DesktopAccessState {
  if (!raw || typeof raw !== 'object') throw new Error('本机权限状态格式无效');
  const value = raw as Record<string, unknown>;
  if (typeof value.active_mode !== 'string' || !ACCESS_MODES.includes(value.active_mode)) {
    throw new Error('本机权限状态的活动模式无效');
  }
  if (typeof value.full_access !== 'boolean') throw new Error('本机权限状态缺少完全访问许可');
  if (typeof value.default_workspace !== 'string') throw new Error('本机权限状态缺少默认工作目录');
  if (typeof value.default_workspace_error !== 'string') {
    throw new Error('本机权限状态缺少默认工作目录错误说明');
  }
  return {
    active_mode: value.active_mode,
    full_access: value.full_access,
    default_workspace: value.default_workspace,
    default_workspace_error: value.default_workspace_error,
  };
}

/** 读取原生层当前活动模式、本机许可与默认工作目录；非桌面宿主显式报错。 */
export async function fetchAccessState(): Promise<DesktopAccessState> {
  if (!isDesktopHost()) throw new Error('请在桌面应用中读取本机权限状态');
  return normalizeAccessState(await invoke('local_access_state'));
}

/** 切换原生层活动模式并返回确认后的状态；非桌面宿主显式报错。 */
export async function setAccessMode(mode: string): Promise<DesktopAccessState> {
  if (!isDesktopHost()) throw new Error('请在桌面应用中切换权限模式');
  if (!ACCESS_MODES.includes(mode)) throw new Error(`未知的权限模式：${mode}`);
  return normalizeAccessState(await invoke('local_access_mode', { mode }));
}

/**
 * 当轮本地能力快照；manifest 在发送/入队时生成并冻结，之后切换工作区或开关不影响它。
 * - workspace 是实际执行目录（受限模式为用户选定目录，完全访问为原生解析的默认工作目录）；
 * - selected_workspace 仅记录用户在受限模式下选定的目录，完全访问时可能为空。
 * - mode 必须是原生层确认后的活动模式。
 */
export type DesktopScope = {
  workspace: string;
  selected_workspace?: string;
  mode: string;
  tools: string[];
  device: string;
  device_id?: string;
  manifest?: DesktopManifestTool[];
};

export interface DesktopRequestParts {
  extensions?: Record<string, unknown>;
  desktop_device?: string;
}

export interface DesktopReceiptResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  unknown?: boolean;
  duration_ms?: number;
  truncated?: boolean;
  exit_code?: number;
}

/** 风险类别决定操作路由：read 走 client_execute，write/execute（及未知风险）走审批。 */
export const requiresApproval = (risk: unknown) => risk !== 'read';

/**
 * 事件是否需要审批：按声明风险判定（只读走 client_execute，写入与命令一律走 approve + args_hash）；
 * 完全访问与自动审批放行时由桌面端自动发送 approve，DM 照旧登记为本人批准。
 */
export function eventRequiresApproval(payload: Record<string, unknown>): boolean {
  return requiresApproval(payload.risk);
}

export function device() {
  if (!isDesktopHost()) throw new Error('请使用发起请求的桌面客户端');
  const key = 'ihub.desktop.device.v1';
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

/** 公开设备标识：用于关联设备，不得与设备凭据（device()）相同。 */
export function deviceId() {
  if (!isDesktopHost()) throw new Error('请使用发起请求的桌面客户端');
  const key = 'ihub.desktop.device_id.v1';
  const credential = device();
  let id = localStorage.getItem(key);
  if (!id || id === credential) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

/** 读取原生工具注册表；契约不完整的注册项显式报错，不静默丢弃。 */
export async function fetchRegistry(): Promise<DesktopRegistryTool[]> {
  if (!isDesktopHost()) return [];
  const list = await invoke<DesktopRegistryTool[]>('local_registry');
  if (!Array.isArray(list)) throw new Error('本机工具注册表格式无效');
  const seen = new Set<string>();
  return list.map((tool) => {
    if (!tool || typeof tool.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) {
      throw new Error('本机工具注册表包含无效工具名');
    }
    if (seen.has(tool.name)) throw new Error(`本机工具注册表包含重复工具 ${tool.name}`);
    seen.add(tool.name);
    if (typeof tool.description !== 'string') throw new Error(`本机工具 ${tool.name} 缺少描述`);
    if (!tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) {
      throw new Error(`本机工具 ${tool.name} 的参数定义无效`);
    }
    if (tool.risk !== 'read' && tool.risk !== 'write' && tool.risk !== 'execute') {
      throw new Error(`本机工具 ${tool.name} 的风险类别无效`);
    }
    if (typeof tool.execution !== 'string' || !tool.execution) throw new Error(`本机工具 ${tool.name} 缺少执行方式`);
    if (typeof tool.revision !== 'string' || !tool.revision) throw new Error(`本机工具 ${tool.name} 缺少版本`);
    if (!Array.isArray(tool.supported_modes)) throw new Error(`本机工具 ${tool.name} 缺少支持的权限模式`);
    return tool;
  });
}

/** 解析本机 MCP 映射工具名 `mcp__<server_id>__<tool>` 中的 `server_id`。 */
export function mcpServerIdFromToolName(name: string): string | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const idx = rest.indexOf('__');
  if (idx <= 0) return null;
  return rest.slice(0, idx);
}

/**
 * 注册表、本机开关与输入框模式的交集，按注册表声明顺序生成 v2 清单。
 * 当传入 `selectedMcpServerIds` 时，仅本轮 `@` 选中的本机 MCP 服务工具进入清单；内置工具不受影响。
 */
export function selectDesktopManifest(
  registry: DesktopRegistryTool[],
  enabledTools: string[],
  mode: string,
  selectedMcpServerIds?: string[],
): DesktopManifestTool[] {
  const enabled = new Set(enabledTools);
  const mcpFilter = selectedMcpServerIds ? new Set(selectedMcpServerIds) : null;
  return registry
    .filter((tool) => {
      if (!enabled.has(tool.name) || !tool.supported_modes.includes(mode)) return false;
      if (mcpFilter !== null) {
        const srvId = mcpServerIdFromToolName(tool.name);
        if (srvId !== null && !mcpFilter.has(srvId)) return false;
      }
      return true;
    })
    .map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        // 复制原始参数定义，确保发送后的清单快照不随后续状态变化。
        parameters: JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown>,
      },
      metadata: {
        execution: tool.execution,
        risk: tool.risk,
        revision: tool.revision,
      },
    }));
}

/**
 * 组装本地能力字段：统一使用 extensions.desktop 动态清单 + 顶层 desktop_device。
 * 没有工作区、模式非法或交集为空时不发送本地能力；完全访问也要求非空工作目录。
 */
export function buildDesktopRequest(
  scope: DesktopScope | undefined,
  extensions?: Record<string, unknown>,
): DesktopRequestParts {
  const base: DesktopRequestParts = extensions ? { extensions } : {};
  if (!scope || !scope.workspace || !scope.workspace.trim()) return base;
  if (!ACCESS_MODES.includes(scope.mode)) return base;
  const manifest = scope.manifest ?? [];
  if (manifest.length === 0) return base;
  return {
    ...base,
    extensions: {
      ...(extensions ?? {}),
      desktop: {
        version: 2,
        device_id: scope.device_id || deviceId(),
        workspace: scope.workspace,
        permission_mode: scope.mode,
        tools: manifest,
      },
    },
    desktop_device: scope.device,
  };
}

function isV2Event(event: Record<string, unknown>): boolean {
  return event.revision !== undefined
    || event.tool_call_id !== undefined
    || event.manifest_digest !== undefined;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const record = err as { message?: unknown; error?: unknown };
    if (typeof record.message === 'string') return record.message;
    // 原生层失败回执形如 {error, unknown}。
    if (typeof record.error === 'string') return record.error;
  }
  return String(err);
}

function isUnknownError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { unknown?: unknown }).unknown === true);
}

function successResult(data: unknown, durationMs: number, v2: boolean): DesktopReceiptResult {
  const result: DesktopReceiptResult = { ok: true, data };
  if (!v2) return result;
  result.duration_ms = durationMs;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (typeof record.truncated === 'boolean') result.truncated = record.truncated;
    if (typeof record.exit_code === 'number') result.exit_code = record.exit_code;
  }
  return result;
}

export async function executeDesktop(
  grant: unknown,
  eventId: string,
  payload: Record<string, unknown>,
): Promise<DesktopReceiptResult> {
  const data = grant as { granted?: boolean; operation_id?: string; event?: Record<string, unknown> };
  const event = data?.event;
  if (!data?.granted || data.operation_id !== eventId || !event || event.event_id !== eventId ||
      !payload.args_hash || event.args_hash !== payload.args_hash || event.event_key !== 'desktop_tool') {
    throw new Error('工具授权与确认内容不一致');
  }
  const v2 = isV2Event(event);
  // 原生 Call 沿用 mode 字段；v2 事件若只带 permission_mode，这里显式映射。
  let nativeCall: Record<string, unknown> = event;
  if (nativeCall.mode === undefined && event.permission_mode !== undefined) {
    nativeCall = { ...nativeCall, mode: event.permission_mode };
  }
  if (v2) {
    nativeCall = {
      ...nativeCall,
      ...(event.revision !== undefined ? { revision: event.revision } : {}),
      ...(event.tool_call_id !== undefined ? { tool_call_id: event.tool_call_id } : {}),
      ...(event.manifest_digest !== undefined ? { manifest_digest: event.manifest_digest } : {}),
      event_id: eventId,
    };
  }
  const startedAt = Date.now();
  try {
    const output = await invoke('local_execute', { call: nativeCall });
    return successResult(output, elapsedSince(startedAt), v2);
  } catch (err) {
    const result: DesktopReceiptResult = { ok: false, error: errorMessage(err) };
    if (isUnknownError(err)) result.unknown = true;
    if (v2) result.duration_ms = elapsedSince(startedAt);
    return result;
  }
}
