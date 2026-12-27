// 桌面端运行时地址解析（纯函数，不依赖 Tauri，可在 Node 中直接单测）。
// 优先级：宿主注入的 window.__IHUB_CONFIG__ > 构建期 VITE_* > 本机默认地址。
// 与 chat-web getRuntimeConfig 的 ?? 语义保持一致：显式空串保留为同源相对路径。
export const DEFAULT_DESKTOP_CONFIG = Object.freeze({
  apiBase: 'http://localhost:8101',
  streamerBase: 'http://localhost:8102',
});

function normalizeBase(value) {
  return value.trim().replace(/\/+$/, '');
}

function pickBase(host, key, envValue, fallback) {
  if (typeof host[key] === 'string') return normalizeBase(host[key]);
  if (typeof envValue === 'string') return normalizeBase(envValue);
  return fallback;
}

export function resolveDesktopConfig({ injected, env = {} } = {}) {
  const host = injected && typeof injected === 'object' && !Array.isArray(injected) ? injected : {};
  const safeEnv = env && typeof env === 'object' ? env : {};
  return {
    ...host,
    apiBase: pickBase(host, 'apiBase', safeEnv.VITE_GATEWAY_BASE, DEFAULT_DESKTOP_CONFIG.apiBase),
    streamerBase: pickBase(host, 'streamerBase', safeEnv.VITE_STREAMER_BASE, DEFAULT_DESKTOP_CONFIG.streamerBase),
  };
}

export function installDesktopConfig(win = typeof window !== 'undefined' ? window : undefined, env = {}) {
  const existing = win && typeof win === 'object' ? win.__IHUB_CONFIG__ : undefined;
  const resolved = resolveDesktopConfig({ injected: existing, env });
  if (win && typeof win === 'object') win.__IHUB_CONFIG__ = resolved;
  return resolved;
}
