// Auth 管理端 HTTP 封装：统一信封解析、错误码中文映射、登录态失效回调。
// 只访问内网 Auth（/api/v1/auth/*），不经过公网 Gateway。

const CODE_MESSAGES = {
  10000: '服务内部错误',
  10001: '请求参数不合法',
  10002: '资源不存在',
  10003: '上游服务不可用',
  11001: '登录态或凭据无效',
  11002: '用户名、邮箱或昵称已被占用',
  11003: '权限不足，不允许该操作',
  11004: '验证码错误或已过期',
  11005: '操作过于频繁，请稍后再试',
  11006: '昵称资源已耗尽，请稍后再试',
  11007: '邮件服务不可用',
};

export class ApiError extends Error {
  constructor(message, code = -1, status = 0, requestId = '') {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}

export function apiBase() {
  return (import.meta.env.VITE_AUTH_BASE || '').replace(/\/$/, '');
}

let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

function parseEnvelope(text, resp) {
  let env = null;
  if (text) {
    try {
      env = JSON.parse(text);
    } catch {
      env = null;
    }
  }
  if (!env || typeof env !== 'object') {
    return { code: resp.ok ? 0 : resp.status, message: text.slice(0, 200), request_id: '', data: null };
  }
  return env;
}

export async function request(path, { method = 'GET', body, token, signal } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let resp;
  try {
    resp = await fetch(`${apiBase()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError('网络异常，无法连接 Auth 服务', -1, 0, '');
  }

  const text = await resp.text();
  const env = parseEnvelope(text, resp);
  const code = env.code ?? (resp.ok ? 0 : resp.status);

  // 仅在携带会话令牌时视为登录态失效；登录接口自身的 11001 是凭据错误，不在此清态。
  if ((resp.status === 401 || code === 11001) && token && unauthorizedHandler) {
    unauthorizedHandler(env);
  }

  if (!resp.ok || code !== 0) {
    throw new ApiError(
      CODE_MESSAGES[code] || env.message || `请求失败（HTTP ${resp.status}）`,
      code,
      resp.status,
      env.request_id || '',
    );
  }

  return { data: env.data, requestId: env.request_id || '', httpStatus: resp.status };
}
