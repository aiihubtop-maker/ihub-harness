import type { CustomModelItem, SaveCustomModelPayload } from '@/lib/api/auth';
import { readJson, writeJson } from '@/lib/storage';

const STORAGE_KEY = 'ihub.desktop.offline_models.v1';

interface StoredLocalModel extends CustomModelItem {
  api_key: string;
}

/** 生成 API 密钥脱敏掩码，避免界面明文回显。 */
export function maskApiKey(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

function readAll(): StoredLocalModel[] {
  const list = readJson<unknown>(STORAGE_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is StoredLocalModel => Boolean(item && typeof item === 'object' && typeof (item as StoredLocalModel).id === 'string'));
}

function writeAll(list: StoredLocalModel[]) {
  writeJson(STORAGE_KEY, list);
}

function toPublicItem(item: StoredLocalModel): CustomModelItem {
  const { api_key: _secret, ...rest } = item;
  return {
    ...rest,
    api_key_mask: rest.api_key_mask || maskApiKey(item.api_key || ''),
  };
}

function newLocalId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return `local_${crypto.randomUUID()}`;
  return `local_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

export function listLocalModels(): CustomModelItem[] {
  return readAll().map(toPublicItem);
}

export function getLocalModelSecret(id: string): string {
  const hit = readAll().find((m) => m.id === id);
  return hit?.api_key || '';
}

export function createLocalModel(payload: SaveCustomModelPayload): CustomModelItem {
  const now = new Date().toISOString();
  const apiKey = payload.api_key.trim();
  const created: StoredLocalModel = {
    id: newLocalId(),
    provider: payload.provider,
    model_id: payload.model_id,
    model_name: payload.model_name,
    base_url: payload.base_url,
    api_key: apiKey,
    api_key_mask: maskApiKey(apiKey),
    max_input_tokens: payload.max_input_tokens,
    max_output_tokens: payload.max_output_tokens,
    thinking: payload.thinking,
    thinking_levels: payload.thinking_levels,
    temperature: payload.temperature,
    top_p: payload.top_p,
    top_k: payload.top_k,
    created_at: now,
    updated_at: now,
  };
  writeAll([created, ...readAll()]);
  return toPublicItem(created);
}

export function updateLocalModel(id: string, payload: SaveCustomModelPayload): CustomModelItem {
  const list = readAll();
  const idx = list.findIndex((m) => m.id === id);
  if (idx < 0) throw new Error('本地模型配置不存在');
  const prev = list[idx];
  const nextKey = payload.api_key.trim() || prev.api_key;
  const updated: StoredLocalModel = {
    ...prev,
    provider: payload.provider,
    model_id: payload.model_id,
    model_name: payload.model_name,
    base_url: payload.base_url,
    api_key: nextKey,
    api_key_mask: maskApiKey(nextKey),
    max_input_tokens: payload.max_input_tokens,
    max_output_tokens: payload.max_output_tokens,
    thinking: payload.thinking,
    thinking_levels: payload.thinking_levels,
    temperature: payload.temperature,
    top_p: payload.top_p,
    top_k: payload.top_k,
    updated_at: new Date().toISOString(),
  };
  const next = list.slice();
  next[idx] = updated;
  writeAll(next);
  return toPublicItem(updated);
}

export function deleteLocalModel(id: string): void {
  writeAll(readAll().filter((m) => m.id !== id));
}
