/**
 * src/runtime-config.js 的类型声明。
 *
 * 该模块保持纯 JS（Node 原生测试直接 import，不经打包器），
 * 桌面端 TS 代码通过本声明文件获得类型。
 */

export interface DesktopRuntimeConfig {
  apiBase: string;
  streamerBase: string;
  [key: string]: unknown;
}

export const DEFAULT_DESKTOP_CONFIG: Readonly<{ apiBase: string; streamerBase: string }>;

export function resolveDesktopConfig(input?: {
  injected?: unknown;
  env?: Record<string, unknown>;
}): DesktopRuntimeConfig;

export function installDesktopConfig(
  win?: (Window & { __IHUB_CONFIG__?: unknown }) | undefined,
  env?: Record<string, unknown>,
): DesktopRuntimeConfig;
