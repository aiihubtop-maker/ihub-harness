import { apiRequest, assertOk, setUnauthorizedHandler } from '@/lib/api/client';
import type { AuthData, AuthForm, AuthUser, LoginMethod } from '@/lib/types';

const TOKEN_KEY = 'ihub_token';
const USER_KEY = 'ihub_user';

import { readItem, readJson, removeItem, writeItem, writeJson } from '@/lib/storage';

export function getToken(): string {
  return readItem(TOKEN_KEY) || '';
}

export function getStoredUser(): AuthUser | null {
  return readJson<AuthUser | null>(USER_KEY, null);
}

export function saveSession(token: string, user?: AuthUser) {
  writeItem(TOKEN_KEY, token);
  if (user) writeJson(USER_KEY, user);
}

export function clearSession() {
  removeItem(TOKEN_KEY);
  removeItem(USER_KEY);
}

/** 绑定身份失效回调：清理本地登录态并交由上层回到登录页。 */
export function bindUnauthorized(handler: (env: unknown) => void) {
  setUnauthorizedHandler((env) => {
    clearSession();
    handler?.(env);
  });
}

export interface SendEmailCodeInput {
  purpose: 'login' | 'register';
  email?: string;
  username?: string;
  password?: string;
}

export async function sendEmailCode({ purpose, email, username, password }: SendEmailCodeInput) {
  const body: Record<string, unknown> = { purpose };
  if (email) body.email = email;
  if (username) body.username = username;
  if (password) body.password = password;
  const env = await apiRequest('/api/v1/auth/email-code', {
    method: 'POST',
    body,
  });
  return assertOk(env);
}

export interface LoginInput {
  username?: string;
  email?: string;
  password?: string;
  emailCode?: string;
  loginType?: LoginMethod;
}

export async function login({ username, email, password, emailCode, loginType = 'password' }: LoginInput): Promise<AuthData> {
  const body = loginType === 'email_code'
    ? { email, email_code: emailCode }
    : { username, password };
  const env = await apiRequest('/api/v1/auth/login', {
    method: 'POST',
    body,
  });
  const data = assertOk<AuthData>(env);
  const token = data?.token || data?.session_token || data?.session?.token || '';
  saveSession(token, data?.user || (data as AuthUser));
  return data;
}

export interface RegisterInput {
  username?: string;
  email?: string;
  password?: string;
  emailCode?: string;
}

export async function register({ username, email, password, emailCode }: RegisterInput): Promise<AuthData> {
  const env = await apiRequest('/api/v1/auth/register', {
    method: 'POST',
    body: { username, email, password, email_code: emailCode },
  });
  const data = assertOk<AuthData>(env);
  if (data?.status === 'pending') return data;
  if (data?.token || data?.session_token) {
    saveSession(data.token ?? data.session_token ?? '', data?.user || (data as AuthUser));
  }
  return data;
}

export async function logout() {
  const token = getToken();
  try {
    if (token) {
      await apiRequest('/api/v1/auth/logout', { method: 'POST', token, body: {} });
    }
  } catch {
    // 本地登出优先，服务端失败也清理本地态
  } finally {
    clearSession();
  }
}

export async function me(): Promise<AuthUser> {
  const env = await apiRequest('/api/v1/auth/me', { method: 'GET', token: getToken() });
  const data = assertOk<AuthData>(env);
  const user = (data?.user || data) as AuthUser;
  saveSession(getToken(), user);
  return user;
}

export async function updateNickname(nickname: string): Promise<AuthUser> {
  const env = await apiRequest('/api/v1/auth/me', {
    method: 'PATCH',
    token: getToken(),
    body: { nickname: nickname.trim() },
  });
  const data = assertOk<AuthData>(env);
  const user = (data?.user || data) as AuthUser;
  saveSession(getToken(), user);
  return user;
}

export type ModelProvider = 'openai' | 'anthropic';

export interface ThinkingLevelOption {
  key: string;
  name: string;
}

export interface CustomModelItem {
  id: string;
  provider: ModelProvider;
  model_id: string;
  model_name: string;
  base_url: string;
  api_key_mask: string;
  max_input_tokens: number | null;
  max_output_tokens: number | null;
  thinking: boolean;
  thinking_levels?: ThinkingLevelOption[];
  temperature: number | null;
  top_p: number | null;
  top_k: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface SaveCustomModelPayload {
  provider: ModelProvider;
  model_id: string;
  model_name: string;
  base_url: string;
  api_key: string;
  max_input_tokens: number | null;
  max_output_tokens: number | null;
  thinking: boolean;
  thinking_levels: ThinkingLevelOption[];
  temperature: number | null;
  top_p: number | null;
  top_k: number | null;
}

export async function listCustomModels(): Promise<CustomModelItem[]> {
  const env = await apiRequest('/api/v1/me/models', {
    method: 'GET',
    token: getToken(),
  });
  const data = assertOk<{ models?: CustomModelItem[] }>(env);
  return Array.isArray(data?.models) ? data.models : [];
}

export async function createCustomModel(payload: SaveCustomModelPayload): Promise<CustomModelItem> {
  const env = await apiRequest('/api/v1/me/models', {
    method: 'POST',
    token: getToken(),
    body: payload,
  });
  return assertOk(env) as unknown as CustomModelItem;
}

export async function updateCustomModel(
  id: string,
  payload: SaveCustomModelPayload,
): Promise<CustomModelItem> {
  const env = await apiRequest(`/api/v1/me/models/${encodeURIComponent(id)}`, {
    method: 'PUT',
    token: getToken(),
    body: payload,
  });
  return assertOk(env) as unknown as CustomModelItem;
}

export async function deleteCustomModel(id: string): Promise<void> {
  const env = await apiRequest(`/api/v1/me/models/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token: getToken(),
  });
  assertOk(env);
}

export interface SessionFolderItem {
  id: string;
  name: string;
  created_at?: string;
  updated_at?: string;
}

export interface SessionFoldersSnapshot {
  folders: SessionFolderItem[];
  assignments: Record<string, string>;
}

export async function listSessionFolders(): Promise<SessionFoldersSnapshot> {
  const env = await apiRequest('/api/v1/folders', {
    method: 'GET',
    token: getToken(),
  });
  const data = assertOk<Record<string, unknown>>(env);
  return {
    folders: Array.isArray(data?.folders) ? (data.folders as SessionFolderItem[]) : [],
    assignments: (data?.assignments && typeof data.assignments === 'object' ? data.assignments : {}) as Record<string, string>,
  };
}

export async function createSessionFolder(name: string): Promise<SessionFolderItem> {
  const env = await apiRequest('/api/v1/folders', {
    method: 'POST',
    token: getToken(),
    body: { name },
  });
  return assertOk(env) as unknown as SessionFolderItem;
}

export async function renameSessionFolder(id: string, name: string): Promise<SessionFolderItem> {
  const env = await apiRequest(`/api/v1/folders/${encodeURIComponent(id)}`, {
    method: 'PUT',
    token: getToken(),
    body: { name },
  });
  return assertOk(env) as unknown as SessionFolderItem;
}

export async function deleteSessionFolder(id: string): Promise<void> {
  const env = await apiRequest(`/api/v1/folders/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token: getToken(),
  });
  assertOk(env);
}

export async function assignSessionFolder(sessionId: string, folderId: string | null): Promise<void> {
  const env = await apiRequest(`/api/v1/sessions/${encodeURIComponent(sessionId)}/folder`, {
    method: 'PUT',
    token: getToken(),
    body: { folder_id: folderId || '' },
  });
  assertOk(env);
}

export type { AuthForm };
