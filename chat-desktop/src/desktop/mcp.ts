import { invoke } from '@tauri-apps/api/core';
import { isDesktopHost } from './host';
import { selectDesktopManifest, type DesktopRegistryTool, type DesktopRisk } from './tools';

export type McpTransport = 'stdio' | 'http';

export interface McpToolSnapshot {
  name: string;
  raw_name: string;
  description: string;
  parameters: Record<string, unknown> | null;
  risk: DesktopRisk;
  read_only_hint: boolean;
  revision: string;
  available: boolean;
  unavailable_reason: string;
}

export interface McpServerView {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  cwd: string;
  env_keys: string[];
  url: string;
  header_keys: string[];
  default_args: Record<string, unknown>;
  default_meta: Record<string, unknown>;
  timeout_secs: number;
  tools: McpToolSnapshot[];
  last_refresh_at: number | null;
  last_error: string;
}

export interface SecretEntry {
  key: string;
  value?: string;
}

export interface McpServerInput {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  cwd: string;
  env: SecretEntry[];
  url: string;
  headers: SecretEntry[];
  default_args?: Record<string, unknown>;
  default_meta?: Record<string, unknown>;
  timeout_secs: number;
}

export const MAX_DESKTOP_TOOLS = 32;
export const MAX_MANIFEST_BYTES = 64 * 1024;
const TOOL_LIMITS_STORAGE_KEY = 'ihub_desktop_tool_limits';

export interface DesktopToolLimits {
  maxTools: number;
  maxBytes: number;
}

export function loadDesktopToolLimits(): DesktopToolLimits {
  try {
    const raw = localStorage.getItem(TOOL_LIMITS_STORAGE_KEY);
    if (!raw) return { maxTools: MAX_DESKTOP_TOOLS, maxBytes: MAX_MANIFEST_BYTES };
    const parsed = JSON.parse(raw) as Partial<DesktopToolLimits>;
    const maxTools = Number.isInteger(parsed.maxTools) && (parsed.maxTools as number) >= 1 && (parsed.maxTools as number) <= 500
      ? (parsed.maxTools as number)
      : MAX_DESKTOP_TOOLS;
    const maxBytes = Number.isInteger(parsed.maxBytes) && (parsed.maxBytes as number) >= 4096 && (parsed.maxBytes as number) <= 1024 * 1024
      ? (parsed.maxBytes as number)
      : MAX_MANIFEST_BYTES;
    return { maxTools, maxBytes };
  } catch {
    return { maxTools: MAX_DESKTOP_TOOLS, maxBytes: MAX_MANIFEST_BYTES };
  }
}

export function saveDesktopToolLimits(limits: DesktopToolLimits): DesktopToolLimits {
  const safe: DesktopToolLimits = {
    maxTools: Math.max(1, Math.min(500, Math.round(limits.maxTools) || MAX_DESKTOP_TOOLS)),
    maxBytes: Math.max(4096, Math.min(1024 * 1024, Math.round(limits.maxBytes) || MAX_MANIFEST_BYTES)),
  };
  try {
    localStorage.setItem(TOOL_LIMITS_STORAGE_KEY, JSON.stringify(safe));
  } catch {
    // ignore storage errors
  }
  return safe;
}

/** 按 UTF-8 字节数保守估算输入 Token（每 3 字节约 1 Token，中文与 JSON Schema 均不低估）。 */
export function estimateInputTokens(text: string): number {
  if (!text) return 0;
  const bytes = new TextEncoder().encode(text).length;
  return Math.ceil(bytes / 3);
}

export interface ManifestBudget {
  count: number;
  bytes: number;
  maxTools: number;
  maxBytes: number;
  overTools: boolean;
  overBytes: boolean;
}

/**
 * 计算当前模式下已启用本地工具的清单数量与 UTF-8 字节数。
 * 传入 `selectedMcpServerIds` 时仅计入对应 `@` 选中的本机 MCP 工具（传 `[]` 即仅统计内置基础清单）。
 */
export function measureManifestBudget(
  registry: DesktopRegistryTool[],
  enabledTools: string[],
  mode: string,
  selectedMcpServerIds?: string[],
  limits?: DesktopToolLimits,
): ManifestBudget {
  const activeLimits = limits ?? loadDesktopToolLimits();
  const manifest = selectDesktopManifest(registry, enabledTools, mode, selectedMcpServerIds);
  const bytes = new TextEncoder().encode(JSON.stringify(manifest)).length;
  return {
    count: manifest.length,
    bytes,
    maxTools: activeLimits.maxTools,
    maxBytes: activeLimits.maxBytes,
    overTools: manifest.length > activeLimits.maxTools,
    overBytes: bytes > activeLimits.maxBytes,
  };
}

function ensureDesktop(): void {
  if (!isDesktopHost()) {
    throw new Error('请在桌面应用中管理 MCP 服务');
  }
}

export async function listMcpServers(): Promise<McpServerView[]> {
  if (!isDesktopHost()) return [];
  const list = await invoke<McpServerView[]>('mcp_list_servers');
  return Array.isArray(list) ? list : [];
}

export async function saveMcpServer(input: McpServerInput, refresh = true): Promise<McpServerView> {
  ensureDesktop();
  return invoke<McpServerView>('mcp_save_server', { input, refresh });
}

export async function refreshMcpServer(id: string): Promise<McpServerView> {
  ensureDesktop();
  return invoke<McpServerView>('mcp_refresh_server', { id });
}

export async function deleteMcpServer(id: string): Promise<McpServerView[]> {
  ensureDesktop();
  const list = await invoke<McpServerView[]>('mcp_delete_server', { id });
  return Array.isArray(list) ? list : [];
}

export interface StdioBinaryInfo {
  path: string;
  file_name: string;
  size_bytes: number;
}

export interface ImportStdioResult {
  status: 'imported' | 'conflict';
  path: string;
  file_name: string;
  size_bytes: number;
  suggested_name: string;
}

export async function listStdioBinaries(): Promise<StdioBinaryInfo[]> {
  if (!isDesktopHost()) return [];
  const list = await invoke<StdioBinaryInfo[]>('mcp_list_stdio_binaries');
  return Array.isArray(list) ? list : [];
}

export async function importStdioBinary(
  sourcePath: string,
  options?: { conflict?: 'ask' | 'overwrite'; targetName?: string },
): Promise<ImportStdioResult> {
  ensureDesktop();
  return invoke<ImportStdioResult>('mcp_import_stdio_binary', {
    sourcePath,
    conflict: options?.conflict ?? 'ask',
    targetName: options?.targetName ?? null,
  });
}

export async function deleteStdioBinary(targetPath: string): Promise<void> {
  ensureDesktop();
  await invoke<void>('mcp_delete_stdio_binary', { targetPath });
}

export async function setMcpToolRisk(
  serverId: string,
  rawName: string,
  risk: DesktopRisk,
): Promise<McpServerView> {
  ensureDesktop();
  return invoke<McpServerView>('mcp_set_tool_risk', { serverId, rawName, risk });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** 将 mcpServers 键名归一化为符合 `^[A-Za-z0-9-]{1,20}$` 的服务 ID，并在批次内去重。 */
function normalizeImportedId(rawKey: string, used: Set<string>, index: number): string {
  let base = rawKey
    .trim()
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!base) base = `mcp-${index + 1}`;
  base = base.slice(0, 20).replace(/-+$/g, '') || `mcp-${index + 1}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 20 - suffix.length).replace(/-+$/g, '') || 'mcp'}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new Error(`无法为「${rawKey}」生成唯一的服务 ID`);
}

function parseSecretMap(raw: unknown, label: string, serverKey: string): SecretEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!isPlainObject(raw)) {
    throw new Error(`服务「${serverKey}」的 ${label} 必须是 JSON 对象`);
  }
  const entries: SecretEntry[] = [];
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key) continue;
    const value = typeof v === 'string' ? v : String(v ?? '');
    if (!value) {
      throw new Error(`服务「${serverKey}」的 ${label}「${key}」不能为空`);
    }
    entries.push({ key, value });
  }
  return entries;
}

function parseOptionalJsonObject(
  raw: unknown,
  label: string,
  serverKey: string,
): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new Error(`服务「${serverKey}」的 ${label} 必须是 JSON 对象`);
  }
  return raw;
}

/**
 * 解析标准 `mcpServers` / `servers` 或裸映射 JSON，返回可提交给 `saveMcpServer` 的列表。
 * 支持 stdio 与 Streamable HTTP；明确拒绝已废弃的独立 sse 传输。
 */
export function parseMcpServersJson(rawText: string): McpServerInput[] {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('请粘贴 MCP 配置 JSON');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`JSON 格式无效：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('配置根节点必须是 JSON 对象');
  }

  let mapObj: Record<string, unknown>;
  if ('mcpServers' in parsed) {
    if (!isPlainObject(parsed.mcpServers)) {
      throw new Error('mcpServers 必须是 JSON 对象');
    }
    mapObj = parsed.mcpServers;
  } else if ('servers' in parsed) {
    if (!isPlainObject(parsed.servers)) {
      throw new Error('servers 必须是 JSON 对象');
    }
    mapObj = parsed.servers;
  } else {
    mapObj = parsed;
  }

  const entries = Object.entries(mapObj);
  if (entries.length === 0) {
    throw new Error('未在 JSON 中找到任何 MCP 服务配置');
  }

  const usedIds = new Set<string>();
  return entries.map(([rawKey, rawVal], idx) => {
    if (!isPlainObject(rawVal)) {
      throw new Error(`服务「${rawKey}」的配置必须是 JSON 对象`);
    }
    const id = normalizeImportedId(
      typeof rawVal.id === 'string' && rawVal.id.trim() ? rawVal.id : rawKey,
      usedIds,
      idx,
    );
    const nameRaw = typeof rawVal.name === 'string' && rawVal.name.trim() ? rawVal.name.trim() : rawKey.trim();
    const name = (nameRaw || id).slice(0, 64);

    const declaredType = String(rawVal.transport ?? rawVal.type ?? '').trim().toLowerCase();
    const hasUrl = typeof rawVal.url === 'string' && rawVal.url.trim().length > 0;
    const hasCmd = typeof rawVal.command === 'string' && rawVal.command.trim().length > 0;

    let transport: McpTransport;
    if (declaredType === 'sse') {
      throw new Error(`服务「${rawKey}」使用已废弃的独立 SSE 传输，当前仅支持 stdio 与 Streamable HTTP`);
    } else if (declaredType === 'http' || declaredType === 'streamable-http' || declaredType === 'streamable_http' || declaredType === 'streamablehttp') {
      transport = 'http';
    } else if (declaredType === 'stdio') {
      transport = 'stdio';
    } else if (declaredType) {
      throw new Error(`服务「${rawKey}」的传输类型不支持：${declaredType}`);
    } else if (hasUrl) {
      transport = 'http';
    } else if (hasCmd) {
      transport = 'stdio';
    } else {
      throw new Error(`服务「${rawKey}」缺少 command 或 url`);
    }

    const enabled =
      typeof rawVal.enabled === 'boolean'
        ? rawVal.enabled
        : typeof rawVal.disabled === 'boolean'
          ? !rawVal.disabled
          : true;

    const rawTimeout = rawVal.timeout_secs ?? rawVal.timeout;
    let timeoutSecs = 60;
    if (rawTimeout !== undefined && rawTimeout !== null) {
      const n = Number(rawTimeout);
      if (!Number.isInteger(n) || n < 1 || n > 600) {
        throw new Error(`服务「${rawKey}」的超时时间须为 1–600 之间的整数（秒）`);
      }
      timeoutSecs = n;
    }

    const defaultArgs = parseOptionalJsonObject(
      rawVal.default_args ?? rawVal.defaultArgs,
      'default_args',
      rawKey,
    );
    const defaultMeta = parseOptionalJsonObject(
      rawVal.default_meta ?? rawVal.defaultMeta,
      'default_meta',
      rawKey,
    );

    if (transport === 'stdio') {
      if (!hasCmd) {
        throw new Error(`服务「${rawKey}」为 stdio 传输，必须提供 command`);
      }
      let args: string[] = [];
      if (rawVal.args !== undefined && rawVal.args !== null) {
        if (!Array.isArray(rawVal.args) || !rawVal.args.every((item) => typeof item === 'string')) {
          throw new Error(`服务「${rawKey}」的 args 必须是字符串数组`);
        }
        args = rawVal.args;
      }
      const cwd = typeof rawVal.cwd === 'string' ? rawVal.cwd.trim() : '';
      const env = parseSecretMap(rawVal.env, 'env', rawKey);
      return {
        id,
        name,
        enabled,
        transport,
        command: String(rawVal.command).trim(),
        args,
        cwd,
        env,
        url: '',
        headers: [],
        default_args: defaultArgs,
        default_meta: defaultMeta,
        timeout_secs: timeoutSecs,
      };
    }

    if (!hasUrl) {
      throw new Error(`服务「${rawKey}」为 HTTP 传输，必须提供 url`);
    }
    const headers = parseSecretMap(rawVal.headers, 'headers', rawKey);
    return {
      id,
      name,
      enabled,
      transport,
      command: '',
      args: [],
      cwd: '',
      env: [],
      url: String(rawVal.url).trim(),
      headers,
      default_args: defaultArgs,
      default_meta: defaultMeta,
      timeout_secs: timeoutSecs,
    };
  });
}
