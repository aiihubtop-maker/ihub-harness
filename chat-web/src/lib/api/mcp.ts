import { apiRequest, assertOk } from '@/lib/api/client';
import { getToken } from '@/lib/api/auth';

export interface RemoteMcpToolSnapshot {
  name: string;
  description: string;
  input_schema?: Record<string, unknown>;
  needs_approval?: boolean;
  read_only_hint?: boolean;
}

export interface RemoteMcpServer {
  id: string;
  name: string;
  enabled: boolean;
  url: string;
  header_keys: string[];
  default_args: Record<string, unknown>;
  timeout_secs: number;
  tools: RemoteMcpToolSnapshot[];
  last_refresh_at: number | null;
  last_error: string;
  created_at?: string;
  updated_at?: string;
}

export interface SaveRemoteMcpPayload {
  name: string;
  enabled?: boolean;
  url: string;
  headers?: Record<string, string>;
  keep_existing_headers?: boolean;
  default_args?: Record<string, unknown>;
  timeout_secs?: number;
}

export async function listRemoteMcpServers(): Promise<RemoteMcpServer[]> {
  const env = await apiRequest('/api/v1/me/mcp-servers', {
    method: 'GET',
    token: getToken(),
  });
  const data = assertOk<{ servers?: RemoteMcpServer[] }>(env);
  return Array.isArray(data?.servers) ? data.servers : [];
}

export async function createRemoteMcpServer(
  payload: SaveRemoteMcpPayload,
): Promise<RemoteMcpServer> {
  const env = await apiRequest('/api/v1/me/mcp-servers', {
    method: 'POST',
    token: getToken(),
    body: payload,
  });
  return assertOk(env) as unknown as RemoteMcpServer;
}

export async function updateRemoteMcpServer(
  id: string,
  payload: SaveRemoteMcpPayload,
): Promise<RemoteMcpServer> {
  const env = await apiRequest(`/api/v1/me/mcp-servers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    token: getToken(),
    body: payload,
  });
  return assertOk(env) as unknown as RemoteMcpServer;
}

export async function deleteRemoteMcpServer(id: string): Promise<void> {
  const env = await apiRequest(`/api/v1/me/mcp-servers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token: getToken(),
  });
  assertOk(env);
}

export async function refreshRemoteMcpServer(id: string): Promise<RemoteMcpServer> {
  const env = await apiRequest(`/api/v1/me/mcp-servers/${encodeURIComponent(id)}/refresh`, {
    method: 'POST',
    token: getToken(),
  });
  return assertOk(env) as unknown as RemoteMcpServer;
}
