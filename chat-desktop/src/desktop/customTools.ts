import { invoke } from '@tauri-apps/api/core';
import { isDesktopHost } from './host';
import type { DesktopRisk } from './tools';

export interface CustomToolConfig {
  id: string;
  label: string;
  description: string;
  binary_path: string;
  args_template: string[];
  parameters_schema?: Record<string, unknown> | null;
  risk: DesktopRisk;
  timeout_secs: number;
  cwd: string;
  revision: string;
}

export interface CustomToolInput {
  id: string;
  label: string;
  description: string;
  binary_path: string;
  args_template: string[];
  parameters_schema?: Record<string, unknown> | null;
  risk: DesktopRisk;
  timeout_secs: number;
  cwd: string;
}

export interface CustomBinaryImportResult {
  status: 'imported' | 'conflict';
  path: string;
  file_name: string;
  size_bytes: number;
  suggested_name: string;
}

function ensureDesktop(): void {
  if (!isDesktopHost()) {
    throw new Error('请在桌面应用中管理自定义本地工具');
  }
}

export async function listCustomTools(): Promise<CustomToolConfig[]> {
  if (!isDesktopHost()) return [];
  const list = await invoke<CustomToolConfig[]>('custom_tool_list');
  return Array.isArray(list) ? list : [];
}

export async function saveCustomTool(input: CustomToolInput): Promise<CustomToolConfig[]> {
  ensureDesktop();
  const list = await invoke<CustomToolConfig[]>('custom_tool_save', { input });
  return Array.isArray(list) ? list : [];
}

export async function deleteCustomTool(id: string, deleteBinary = false): Promise<CustomToolConfig[]> {
  ensureDesktop();
  const list = await invoke<CustomToolConfig[]>('custom_tool_delete', { id, deleteBinary });
  return Array.isArray(list) ? list : [];
}

export async function importCustomToolBinary(
  sourcePath: string,
  options?: { conflict?: 'ask' | 'overwrite'; targetName?: string },
): Promise<CustomBinaryImportResult> {
  ensureDesktop();
  return invoke<CustomBinaryImportResult>('custom_tool_import_binary', {
    sourcePath,
    conflict: options?.conflict ?? 'ask',
    targetName: options?.targetName ?? null,
  });
}

export async function deleteCustomToolBinary(targetPath: string): Promise<void> {
  ensureDesktop();
  await invoke<void>('custom_tool_delete_binary', { targetPath });
}
