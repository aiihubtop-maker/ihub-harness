import type { ApiEnvelope, RuntimeConfig, RuntimeConfigInput } from '@/lib/types';

/**
 * 统一 Gateway / Streamer 请求封装。
 *
 * - 浏览器开发经 Vite 代理（相对路径）；桌面/移动宿主通过 window.__IHUB_CONFIG__ 注入绝对地址。
 * - 所有业务请求携带 Authorization Bearer（Session Token 或个人 API Key）。
 * - 401/11001 统一触发身份失效回调（清本地登录态回到登录页），不静默吞掉状态。
 */

type UnauthorizedHandler = (env: ApiEnvelope) => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;
let offlineMode = false;

/** 切换离线模式硬阻断开关：开启后任何 apiRequest 均直接拦截，不会向后端发起请求。 */
export function setOfflineMode(enabled: boolean) {
  offlineMode = enabled;
}

export function isOfflineMode(): boolean {
  return offlineMode;
}

export class ApiError extends Error {
  code: number;
  status: number;
  requestId: string;

  constructor(message: string, code = -1, status = 0, requestId = '') {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}

export function setUnauthorizedHandler(fn: UnauthorizedHandler | null) {
  unauthorizedHandler = fn;
}

export function notifyUnauthorized(env: ApiEnvelope) {
  if (!unauthorizedHandler) return;
  try {
    unauthorizedHandler(env);
  } catch {
    // 回调失败不能影响主流程
  }
}

export function getRuntimeConfig(): RuntimeConfig {
  const w = typeof window !== 'undefined'
    ? (window as Window & { __IHUB_CONFIG__?: RuntimeConfigInput }).__IHUB_CONFIG__ || {}
    : {};
  return {
    apiBase: (w.apiBase ?? import.meta.env?.VITE_GATEWAY_BASE ?? '').replace(/\/$/, ''),
    streamerBase: (w.streamerBase ?? import.meta.env?.VITE_STREAMER_BASE ?? '').replace(/\/$/, ''),
    fetchImpl: w.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null),
    EventSourceImpl: w.EventSourceImpl || w.EventSource || (typeof EventSource !== 'undefined' ? EventSource : null),
  };
}

/** 生成幂等键：优先用浏览器原生 UUID，降级到时间戳+随机串。 */
export function newId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `id_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  rawBody?: BodyInit;
  /** 覆盖默认基址（例如直连 Streamer）。 */
  base?: string;
}

export async function apiRequest<T = Record<string, unknown>>(path: string, options: ApiRequestOptions = {}): Promise<ApiEnvelope<T>> {
  if (offlineMode) {
    throw new ApiError('离线模式下不会连接后端', -1, 0);
  }
  const { method = 'GET', body, token, headers = {}, signal, rawBody, base } = options;
  const cfg = getRuntimeConfig();
  const fetchImpl = cfg.fetchImpl;
  if (!fetchImpl) throw new ApiError('fetch unavailable', -1, 0);

  const url = `${base ?? cfg.apiBase}${path}`;
  const h: Record<string, string> = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;

  let payload: BodyInit | undefined;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    h['Content-Type'] = h['Content-Type'] || 'application/json';
    payload = JSON.stringify(body);
  }

  let resp: Response;
  try {
    resp = await fetchImpl(url, { method, headers: h, body: payload, signal });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new ApiError(`网络异常：${err instanceof Error ? err.message : String(err)}`, -1, 0);
  }

  const contentType = resp.headers?.get?.('content-type') || '';
  let parsed: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      parsed = await resp.json();
    } catch {
      parsed = null;
    }
  } else {
    try {
      const text = await resp.text();
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { code: resp.ok ? 0 : resp.status, message: text, data: null };
      }
    } catch {
      parsed = null;
    }
  }

  const env: ApiEnvelope<T> = (parsed && typeof parsed === 'object' ? parsed : {
    code: resp.ok ? 0 : resp.status,
    message: '',
    data: null,
  }) as ApiEnvelope<T>;
  env.__httpStatus = resp.status;

  if (resp.status === 401 || env.code === 11001) {
    // 身份失效：保留未回传结果，清登录态并通知上层
    notifyUnauthorized(env);
    throw new ApiError(env.message || '登录已失效，请重新登录', env.code ?? 11001, resp.status, env.request_id || '');
  }
  return env;
}

/** 校验响应包络并取出 data；非 0 业务码抛出 ApiError。 */
export function assertOk<T = Record<string, unknown>>(env: ApiEnvelope<T> | null | undefined): T {
  if (!env || env.code !== 0) {
    throw new ApiError(env?.message || '请求失败', env?.code ?? -1, env?.__httpStatus ?? 0, env?.request_id || '');
  }
  return env.data as T;
}
