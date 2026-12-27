import { useEffect, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { FolderOpen, ShieldCheck } from 'lucide-react';
import {
  device, deviceId, fetchAccessState as fetchNativeAccessState, fetchRegistry, selectDesktopManifest,
  setAccessMode as setNativeAccessMode,
  type DesktopAccessState, type DesktopRegistryTool, type DesktopScope, type Settings,
} from '@/desktop/tools';
import { isDesktopHost } from '@/desktop/host';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { CustomToolsSection } from '@/components/app/CustomToolsSection';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

const INITIAL_SETTINGS: Settings = { roots: [], tools: [], full_access: false };

export interface DesktopModeOption {
  mode: string;
  name: string;
  description: string;
}

/** 三种权限模式的名称与说明（本地 UI 文案，不进入协议 metadata）。 */
export const DESKTOP_MODE_OPTIONS: DesktopModeOption[] = [
  {
    mode: 'write_approval',
    name: '写入审批',
    description: '读取与查询自动执行；写入、编辑、移动、删除、补丁以及启动或停止命令须本人批准后执行。',
  },
  {
    mode: 'auto_review',
    name: '自动审批',
    description: '读取与查询自动执行；写入与命令先由 AgentPlatform 单独发起一次 AI 审核，放行则自动执行，需要审批时询问你。',
  },
  {
    mode: 'full_access',
    name: '完全访问',
    description: '全部已启用且可用的工具自动执行，不弹应用内确认框、不显示「执行」按钮、不调用 AI 审核；仍遵守敏感路径、系统保护与工具自身限制。',
  },
];

export const DESKTOP_MODE_NAMES: Record<string, string> = DESKTOP_MODE_OPTIONS.reduce<Record<string, string>>(
  (names, item) => ({ ...names, [item.mode]: item.name }),
  {},
);

const MCP_TOOL_GROUP = 'MCP 服务';
const OTHER_TOOL_GROUP = '其它';
const DESKTOP_TOOL_GROUP_ORDER = ['文件与搜索', '文件变更', '运行环境', '终端', '内置浏览器', MCP_TOOL_GROUP, OTHER_TOOL_GROUP];

interface DesktopToolUiMeta {
  label: string;
  group: string;
  /** 二期新增工具：默认关闭，仅本地展示提示；开关状态以原生设置与注册表为准。 */
  defaultOff?: boolean;
}

/** 工具显示名称与分组是本地 UI 元数据；只渲染注册表实际返回的工具，禁止据此伪造工具条目。 */
export const DESKTOP_TOOL_UI_META: Record<string, DesktopToolUiMeta> = {
  list_directory: { label: '列出目录', group: '文件与搜索' },
  read_file: { label: '读取文件', group: '文件与搜索' },
  browser_open: { label: '打开网页', group: '内置浏览器' },
  browser_snapshot: { label: '读取页面内容', group: '内置浏览器' },
  browser_click: { label: '点击元素', group: '内置浏览器' },
  browser_type: { label: '输入文本', group: '内置浏览器' },
  browser_scroll: { label: '滚动页面', group: '内置浏览器' },
  browser_close: { label: '关闭浏览器', group: '内置浏览器' },
  search_files: { label: '搜索文件名', group: '文件与搜索' },
  search_content: { label: '搜索文件内容', group: '文件与搜索' },
  file_info: { label: '查看文件信息', group: '文件与搜索', defaultOff: true },
  write_file: { label: '写入文件', group: '文件变更' },
  edit_file: { label: '编辑文件', group: '文件变更' },
  apply_patch: { label: '应用多文件补丁', group: '文件变更', defaultOff: true },
  create_directory: { label: '创建目录', group: '文件变更', defaultOff: true },
  move_file: { label: '移动或重命名', group: '文件变更', defaultOff: true },
  delete_file: { label: '移至回收站', group: '文件变更', defaultOff: true },
  get_environment: { label: '查询运行环境', group: '运行环境', defaultOff: true },
  execute_command: { label: '通用命令', group: '终端' },
  get_command_output: { label: '获取命令输出', group: '终端' },
  stop_command: { label: '停止命令', group: '终端' },
  execute_powershell: { label: '执行 PowerShell', group: '终端', defaultOff: true },
  execute_cmd: { label: '执行 CMD', group: '终端', defaultOff: true },
};

export function desktopToolUiMeta(name: string): DesktopToolUiMeta | undefined {
  return DESKTOP_TOOL_UI_META[name];
}

export function desktopToolLabel(tool: DesktopRegistryTool): string {
  const meta = DESKTOP_TOOL_UI_META[tool.name];
  if (meta?.label) return meta.label;
  if (tool.name.startsWith('mcp__')) {
    const parts = tool.name.split('__');
    if (parts.length >= 3) {
      return `${parts[1]} · ${parts.slice(2).join('__')}`;
    }
  }
  if (tool.name.startsWith('custom__')) {
    return tool.name.slice('custom__'.length);
  }
  return tool.description || tool.name;
}

export function desktopToolGroup(tool: DesktopRegistryTool): string {
  if (tool.name.startsWith('mcp__')) return MCP_TOOL_GROUP;
  if (tool.name.startsWith('custom__')) return '自定义工具';
  return DESKTOP_TOOL_UI_META[tool.name]?.group || OTHER_TOOL_GROUP;
}

export interface DesktopToolGroup {
  group: string;
  tools: DesktopRegistryTool[];
}

/** 按固定顺序归组注册表工具；未登记 UI 元数据的工具统一归入「其它」。 */
export function groupDesktopTools(registry: DesktopRegistryTool[]): DesktopToolGroup[] {
  const buckets = new Map<string, DesktopRegistryTool[]>();
  for (const tool of registry) {
    const group = desktopToolGroup(tool);
    const list = buckets.get(group);
    if (list) list.push(tool);
    else buckets.set(group, [tool]);
  }
  const ordered: DesktopToolGroup[] = [];
  for (const group of DESKTOP_TOOL_GROUP_ORDER) {
    const tools = buckets.get(group);
    if (tools && tools.length > 0) {
      ordered.push({ group, tools });
      buckets.delete(group);
    }
  }
  for (const [group, tools] of buckets) {
    if (tools.length > 0) ordered.push({ group, tools });
  }
  return ordered;
}

type DesktopState = {
  settings: Settings;
  registry: DesktopRegistryTool[];
  /** 原生层确认后的活动模式。 */
  activeMode: string;
  /** 最近一次受限模式，用于退出完全访问时恢复。 */
  restrictedMode: string;
  /** 用户在受限模式下选定的工作区；完全访问期间仅保留用于退出恢复。 */
  workspace: string;
  defaultWorkspace: string;
  defaultWorkspaceError: string;
  error: string;
  busy: boolean;
  ready: boolean;
};

const listeners = new Set<() => void>();
let state: DesktopState = {
  settings: INITIAL_SETTINGS,
  registry: [],
  activeMode: 'write_approval',
  restrictedMode: 'write_approval',
  workspace: '',
  defaultWorkspace: '',
  defaultWorkspaceError: '',
  error: '',
  busy: false,
  ready: false,
};
function update(value: Partial<DesktopState>) {
  state = { ...state, ...value };
  listeners.forEach(fn => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
const snapshot = () => state;

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err);
}
function appendError(message: string) {
  if (!message) return;
  update({ error: state.error ? `${state.error}；${message}` : message });
}
function normalizeSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object') throw new Error('本机设置格式无效');
  const value = raw as Partial<Settings>;
  if (!Array.isArray(value.roots) || !value.roots.every((p) => typeof p === 'string')) {
    throw new Error('本机设置缺少允许目录');
  }
  if (!Array.isArray(value.tools) || !value.tools.every((t) => typeof t === 'string')) {
    throw new Error('本机设置缺少工具开关');
  }
  if (typeof value.full_access !== 'boolean') throw new Error('本机设置缺少完全访问许可');
  return { roots: [...value.roots], tools: [...value.tools], full_access: value.full_access };
}

/** 把原生确认后的权限快照合并进界面状态；活动模式、许可与默认目录均以原生结果为准。 */
function accessPatch(access: DesktopAccessState, current: DesktopState): Partial<DesktopState> {
  const activeMode = access.active_mode;
  return {
    activeMode,
    restrictedMode: activeMode === 'full_access' ? current.restrictedMode : activeMode,
    defaultWorkspace: access.default_workspace,
    defaultWorkspaceError: access.default_workspace_error,
    settings: { ...current.settings, full_access: access.full_access },
    workspace: activeMode === 'full_access'
      ? current.workspace
      : (current.settings.roots.includes(current.workspace) ? current.workspace : ''),
  };
}

let registryTask: Promise<void> | null = null;
function ensureRegistry() {
  if (registryTask) return registryTask;
  registryTask = fetchRegistry().then(
    (registry) => { update({ registry }); },
    (e) => {
      registryTask = null;
      appendError(`读取本机工具注册表失败：${errorText(e)}`);
    },
  );
  return registryTask;
}

let stateTask: Promise<void> | null = null;
/**
 * 幂等初始化本地工具状态（设置、注册表、原生活动模式）。
 * 不依赖任何选择器挂载即可调用；失败信息保留在 error 中，不抛出。
 */
export function ensureDesktopState(): Promise<void> {
  if (stateTask) return stateTask;
  if (!isDesktopHost()) {
    update({ ready: true });
    return Promise.resolve();
  }
  stateTask = (async () => {
    update({ error: '' });
    const registryPromise = ensureRegistry();
    try {
      const settings = normalizeSettings(
        await invoke<Settings>('local_settings', { action: 'get', value: '', enabled: false }),
      );
      update({ settings });
    } catch (e) {
      appendError(`读取本机设置失败：${errorText(e)}`);
    }
    try {
      const access = await fetchNativeAccessState();
      update(accessPatch(access, state));
    } catch (e) {
      appendError(`读取本机权限状态失败：${errorText(e)}`);
    }
    // 许可即模式：初始化完成后若本机许可开启但活动模式仍受限，自动进入完全访问并以原生结果为准。
    if (state.settings.full_access && state.activeMode !== 'full_access') {
      update({ busy: true });
      try {
        const access = await setNativeAccessMode('full_access');
        const confirmed = access.active_mode === 'full_access';
        update({
          ...accessPatch(access, state),
          busy: false,
          ...(confirmed ? {} : { error: `本机未确认进入完全访问：当前为 ${access.active_mode}` }),
        });
      } catch (e) {
        update({ busy: false });
        appendError(`本机许可已开启，但进入完全访问失败：${errorText(e)}`);
      }
    }
    await registryPromise;
    update({ ready: true });
  })();
  return stateTask;
}

/** 主动重新拉取原生注册表与本机设置（供 MCP 服务变更后同步界面与清单）。 */
export async function refreshDesktopState(): Promise<void> {
  if (!isDesktopHost()) return;
  registryTask = null;
  try {
    const [registry, rawSettings] = await Promise.all([
      fetchRegistry(),
      invoke<Settings>('local_settings', { action: 'get', value: '', enabled: false }),
    ]);
    update({ registry, settings: normalizeSettings(rawSettings) });
  } catch (e) {
    appendError(`刷新本机工具状态失败：${errorText(e)}`);
  }
}

export function useDesktopAccess() {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    if (isDesktopHost()) void ensureDesktopState();
  }, []);
  return {
    settings: current.settings,
    registry: current.registry,
    mode: current.activeMode,
    workspace: current.workspace,
    activeMode: current.activeMode,
    defaultWorkspace: current.defaultWorkspace,
    defaultWorkspaceError: current.defaultWorkspaceError,
    error: current.error,
    busy: current.busy,
    ready: current.ready,
  };
}

export function selectWorkspace(workspace: string): void {
  update({ workspace: workspace && state.settings.roots.includes(workspace) ? workspace : '' });
}

/** 切换原生活动模式；失败时保留当前状态并把原因暴露给界面。 */
async function switchMode(mode: string): Promise<boolean> {
  if (!isDesktopHost()) {
    update({ error: '请在桌面应用中切换权限模式' });
    return false;
  }
  if (state.busy) return false;
  if (state.settings.full_access && mode !== 'full_access') {
    update({ error: '已允许完全访问，许可开启期间活动模式保持完全访问；如需退出请关闭“允许完全访问”。' });
    return false;
  }
  if (mode === 'full_access' && !state.settings.full_access) {
    update({ error: '尚未允许完全访问，不能进入完全访问模式' });
    return false;
  }
  update({ busy: true, error: '' });
  try {
    const access = await setNativeAccessMode(mode);
    const confirmed = access.active_mode === mode;
    update({
      ...accessPatch(access, state),
      busy: false,
      error: confirmed ? '' : `本机未确认权限模式切换：当前为 ${access.active_mode}`,
    });
    return confirmed;
  } catch (e) {
    update({ busy: false, error: `切换权限模式失败：${errorText(e)}` });
    return false;
  }
}

export async function setAccessMode(mode: string): Promise<void> {
  await switchMode(mode);
}

export async function enterFullAccess(): Promise<boolean> {
  if (!isDesktopHost()) {
    update({ error: '请在桌面应用中使用完全访问' });
    return false;
  }
  if (!state.settings.full_access) {
    update({ error: '请先允许本机完全访问，再进入完全访问模式' });
    return false;
  }
  if (state.activeMode === 'full_access') return true;
  return switchMode('full_access');
}

/** 首次启用：保存本机许可成功后立即进入完全访问；取消或保存失败保持原状态。 */
export async function enableFullAccess(): Promise<boolean> {
  if (!isDesktopHost()) {
    update({ error: '请在桌面应用中使用完全访问' });
    return false;
  }
  if (state.busy) return false;
  update({ busy: true, error: '' });
  try {
    const saved = normalizeSettings(
      await invoke<Settings>('local_settings', { action: 'full', value: '', enabled: true }),
    );
    update({ settings: saved });
  } catch (e) {
    update({ busy: false, error: `保存完全访问许可失败：${errorText(e)}` });
    return false;
  }
  try {
    const access = await setNativeAccessMode('full_access');
    const confirmed = access.active_mode === 'full_access';
    update({
      ...accessPatch(access, state),
      busy: false,
      error: confirmed ? '' : '本机未确认进入完全访问模式',
    });
    return confirmed;
  } catch (e) {
    update({ busy: false, error: `已保存完全访问许可，但进入完全访问失败：${errorText(e)}` });
    return false;
  }
}

export async function exitFullAccess(): Promise<void> {
  // 许可即模式：许可开启期间允许模式恒为完全访问，关闭许可请走 disableFullAccess()。
  if (state.settings.full_access) {
    if (state.activeMode !== 'full_access') await switchMode('full_access');
    return;
  }
  const target = state.restrictedMode && state.restrictedMode !== 'full_access'
    ? state.restrictedMode
    : 'write_approval';
  await switchMode(target);
}

/** 关闭本机许可同时撤销完全访问，恢复之前的受限模式与仍有效的工作区。 */
export async function disableFullAccess(): Promise<void> {
  if (!isDesktopHost()) {
    update({ error: '请在桌面应用中管理本机权限' });
    return;
  }
  if (state.busy) return;
  update({ busy: true, error: '' });
  const target = state.restrictedMode && state.restrictedMode !== 'full_access'
    ? state.restrictedMode
    : 'write_approval';
  try {
    const saved = normalizeSettings(
      await invoke<Settings>('local_settings', { action: 'full', value: '', enabled: false }),
    );
    update({ settings: saved });
  } catch (e) {
    update({ busy: false, error: `关闭完全访问许可失败：${errorText(e)}` });
    return;
  }
  try {
    const access = await setNativeAccessMode(target);
    update({ ...accessPatch(access, state), busy: false, error: '' });
  } catch (e) {
    // 撤销许可时原生层已强制退回写入审批，这里保守同步，避免界面停留在完全访问。
    update({
      activeMode: 'write_approval',
      restrictedMode: 'write_approval',
      busy: false,
      error: `已关闭完全访问许可，但同步权限状态失败：${errorText(e)}`,
    });
  }
}

/**
 * 账号或权限变化时重置：
 * 许可开启时重新进入完全访问（以原生返回的 active_mode 为准）；
 * 许可关闭时保持原有行为，原生层回到写入审批并清空原受限模式上下文。
 */
export async function resetAccessMode(): Promise<void> {
  if (!isDesktopHost()) return;
  const permitEnabled = state.settings.full_access;
  const target = permitEnabled ? 'full_access' : 'write_approval';
  try {
    const access = await setNativeAccessMode(target);
    const confirmed = access.active_mode === target;
    update({
      ...accessPatch(access, state),
      ...(permitEnabled ? {} : { restrictedMode: 'write_approval' }),
      error: confirmed ? '' : `本机未确认重置权限模式：当前为 ${access.active_mode}`,
    });
  } catch (e) {
    update({ error: `重置权限模式失败：${errorText(e)}` });
  }
}

/** 维护允许目录与工具开关；完全访问期间增删目录只影响受限模式，不改变本轮执行目录。 */
export async function changeDesktopSettings(action: string, value = '', enabled = false): Promise<void> {
  if (action === 'full') {
    if (enabled) await enableFullAccess();
    else await disableFullAccess();
    return;
  }
  if (!isDesktopHost()) {
    update({ error: '请在桌面应用中管理本机权限' });
    return;
  }
  if (state.busy) return;
  update({ busy: true, error: '' });
  try {
    const settings = normalizeSettings(
      await invoke<Settings>('local_settings', { action, value, enabled }),
    );
    let workspace = state.workspace;
    if (state.activeMode === 'full_access') {
      // 完全访问执行目录由原生默认工作目录决定；这里只维护受限模式的选择，被移除时清空。
      if (action === 'remove' && workspace === value) workspace = '';
      if (!settings.roots.includes(workspace)) workspace = '';
    } else if (action === 'add') {
      workspace = settings.roots.at(-1) || '';
    } else if (!settings.roots.includes(workspace)) {
      workspace = '';
    }
    update({ settings, workspace });
  } catch (e) {
    update({ error: `保存本机设置失败：${errorText(e)}` });
  } finally {
    update({ busy: false });
  }
}

/**
 * 一键开启或关闭注册表中的全部本机工具。
 * 逐项顺序写回原生设置，每项成功后立即更新界面状态；任何失败都保留已完成结果并汇总到 error。
 */
export async function setAllDesktopTools(enabled: boolean): Promise<void> {
  if (!isDesktopHost()) {
    update({ error: '请在桌面应用中管理本机权限' });
    return;
  }
  if (state.busy) {
    update({ error: `当前有其他本机设置操作正在进行，无法${enabled ? '全部开启' : '全部关闭'}，请稍后重试` });
    return;
  }
  const names = state.registry.map((tool) => tool.name);
  if (names.length === 0) return;
  update({ busy: true, error: '' });
  const failures: string[] = [];
  try {
    for (const name of names) {
      try {
        const settings = normalizeSettings(
          await invoke<Settings>('local_settings', { action: 'toggle', value: name, enabled }),
        );
        update({ settings });
      } catch (e) {
        failures.push(`${name}：${errorText(e)}`);
      }
    }
  } finally {
    if (failures.length > 0) {
      update({
        busy: false,
        error: `${enabled ? '全部开启' : '全部关闭'}未完成：${failures.join('；')}`,
      });
    } else {
      update({ busy: false });
    }
  }
}

export function desktopScope(allowed: boolean, selectedLocalMcpIds?: string[]): DesktopScope | undefined {
  const { workspace, activeMode, settings, registry, defaultWorkspace, defaultWorkspaceError } = state;
  if (!allowed || !isDesktopHost()) return undefined;
  const mode = activeMode;
  const isFull = mode === 'full_access';
  if (isFull && (!settings.full_access || defaultWorkspaceError)) return undefined;
  // 完全访问使用原生解析的默认工作目录；受限模式要求用户选定有效工作区。
  const executionWorkspace = isFull ? defaultWorkspace : workspace;
  if (!executionWorkspace || !executionWorkspace.trim()) return undefined;
  const manifest = selectDesktopManifest(registry, settings.tools, mode, selectedLocalMcpIds);
  if (!manifest.length) return undefined;
  return {
    workspace: executionWorkspace,
    ...(workspace ? { selected_workspace: workspace } : {}),
    mode,
    tools: manifest.map((tool) => tool.function.name),
    device: device(),
    device_id: deviceId(),
    manifest,
  };
}

/** Radix Select 不接受空字符串作为选项值，用哨兵值代替「不使用工作区」与「选择目录」。 */
const NONE = '__none__';
const ADD = '__add__';
const PICKER_TRIGGER = 'h-6 w-auto gap-1 border-none bg-transparent px-1.5 text-xs shadow-none hover:bg-accent/60';

export function DesktopPicker() {
  const { settings, workspace, activeMode, error } = useDesktopAccess();
  if (!isDesktopHost()) return null;
  // 完全访问时不渲染任何控件（不是禁用、不是占位），也不能因此中断初始化。
  if (activeMode === 'full_access') return null;
  return <>
    <Tip label={workspace || '选择工作区'}>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <FolderOpen size={15} />
        <Select
          value={workspace || NONE}
          onValueChange={(next) => {
            if (next === ADD) void changeDesktopSettings('add');
            else selectWorkspace(next === NONE ? '' : next);
          }}
        >
          <SelectTrigger aria-label="工作区" className={cn(PICKER_TRIGGER, 'max-w-40')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>不使用工作区</SelectItem>
            {settings.roots.map(p => <SelectItem value={p} key={p}>{p}</SelectItem>)}
            <SelectItem value={ADD}>＋ 选择目录…</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </Tip>
    <div className="flex items-center gap-1 text-xs text-muted-foreground">
      <ShieldCheck size={15} />
      <Select value={activeMode} onValueChange={(next) => void setAccessMode(next)}>
        <SelectTrigger aria-label="执行权限" className={PICKER_TRIGGER}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="write_approval">{DESKTOP_MODE_NAMES.write_approval}</SelectItem>
          <SelectItem value="auto_review">{DESKTOP_MODE_NAMES.auto_review}</SelectItem>
          <SelectItem value="full_access" disabled={!settings.full_access}>{DESKTOP_MODE_NAMES.full_access}</SelectItem>
        </SelectContent>
      </Select>
    </div>
    {workspace && !settings.tools.length && <span className="text-xs">请在设置中开启本地工具</span>}
    {error && <span className="text-xs text-destructive">{error}</span>}
  </>;
}

export interface DesktopSettingsProps {
  authorized?: boolean;
  unauthorizedReason?: string;
}

export function DesktopSettings(props: DesktopSettingsProps) {
  const { authorized = true, unauthorizedReason = '' } = props;
  const {
    settings, registry, activeMode, defaultWorkspace, defaultWorkspaceError, error, busy,
  } = useDesktopAccess();
  // 开启完全访问需二次确认：用应用内对话框，不再弹系统原生 MessageBox
  const [confirmFull, setConfirmFull] = useState(false);
  if (!isDesktopHost()) return <p>请在桌面应用中管理本机权限。</p>;
  const defaultWorkspaceText = defaultWorkspace || '（未解析）';
  return <>
    {!authorized && (
      <p role="alert" className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-700 dark:text-amber-300">
        {unauthorizedReason || '当前账号未开通本机工具权限，工具开关开启也不会发送给模型。'}
      </p>
    )}
    <fieldset disabled={busy} className="space-y-4 text-sm">
    {/* 允许完全访问后目录限制不再生效，隐藏目录管理区；关闭许可后恢复。 */}
    {!settings.full_access && <>
      <div className="flex items-center justify-between">
        <strong>允许的目录</strong>
        <Button size="sm" variant="outline" onClick={() => void changeDesktopSettings('add')}>添加目录</Button>
      </div>
      {settings.roots.map(p => <div key={p} className="flex items-center justify-between gap-3 rounded-lg border p-2">
        <span className="break-all">{p}</span><Button variant="outline" size="sm" onClick={() => void changeDesktopSettings('remove', p)}>移除</Button>
      </div>)}
    </>}
    <div
      onClick={() => settings.full_access ? void disableFullAccess() : setConfirmFull(true)}
      className="flex w-full cursor-pointer items-center justify-between gap-3 py-1 font-medium"
    >
      允许完全访问
      <Switch
        checked={settings.full_access}
        aria-label="允许完全访问"
        onClick={(e) => e.stopPropagation()}
        onCheckedChange={(next) => next ? setConfirmFull(true) : void disableFullAccess()}
      />
    </div>
    <div className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3">
      <strong className="block text-sm">权限模式说明</strong>
      {DESKTOP_MODE_OPTIONS.map((option) => (
        <div key={option.mode} className="space-y-0.5 text-xs leading-5">
          <div className="font-medium text-foreground">
            {option.name}
            <small className="ml-2 font-normal text-muted-foreground">{option.mode}</small>
            {activeMode === option.mode && <small className="ml-2 text-primary">当前模式</small>}
          </div>
          <p className="text-muted-foreground">{option.description}</p>
        </div>
      ))}
      <p className="text-xs leading-5 text-muted-foreground">工具结果会发送给 MasterAgent。受限命令仅支持 pwd 和 ls；完全访问仍遵守敏感路径、系统保护与工具自身限制。</p>
    </div>
    <p className="text-xs leading-5 text-muted-foreground">
      默认工作目录：<span className="break-all font-mono">{defaultWorkspaceText}</span>
      {defaultWorkspace && <>（该路径可能包含 Windows 用户名，会随请求发送给服务端。）</>}
    </p>
    {defaultWorkspaceError && (
      <p role="alert" className="text-xs leading-5 text-destructive">
        默认工作目录不可用：{defaultWorkspaceError}。完全访问期间本地工具已暂停。
      </p>
    )}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="block px-4 py-1">本机工具</strong>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || registry.length === 0}
          onClick={() => void setAllDesktopTools(true)}
        >
          全部开启
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || registry.length === 0}
          onClick={() => void setAllDesktopTools(false)}
        >
          全部关闭
        </Button>
      </div>
    </div>
    <p className="px-4 text-xs leading-5 text-muted-foreground">
      工具清单由本机注册表提供，分组与显示名称仅用于界面展示。新增工具默认关闭，完全访问也不会自动勾选工具；可一键全部开启或全部关闭，批量操作会逐项写回本机设置。
    </p>
    <CustomToolsSection onChanged={refreshDesktopState} />
    {registry.some((tool) => tool.name === 'file_info') && (
      <p role="note" className="mx-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-700 dark:text-amber-300">
        旧版 file_info 调试开关迁移提示：该工具已转为正式工具，请手动确认开关状态；升级不会自动开启新的生产能力。
      </p>
    )}
    {groupDesktopTools(registry).map(({ group, tools }) => (
      <div key={group} className="space-y-2">
        <div className="text-xs font-medium text-muted-foreground">{group}</div>
        <div className="divide-y rounded-xl border px-4">
          {tools.map((tool) => {
            const key = tool.name;
            const label = desktopToolLabel(tool);
            const meta = desktopToolUiMeta(key);
            const checked = settings.tools.includes(key);
            return (
              <div
                key={key}
                onClick={() => void changeDesktopSettings('toggle', key, !checked)}
                className="flex w-full cursor-pointer items-center justify-between gap-3 py-3.5"
              >
                <span>
                  {label}
                  <small className="ml-2 text-muted-foreground">{key}</small>
                  {meta?.defaultOff && !checked && (
                    <small className="ml-2 text-muted-foreground">新增 · 默认关闭</small>
                  )}
                  {tool.description && (
                    <small title={tool.description} className="line-clamp-2 block text-xs font-normal text-muted-foreground">{tool.description}</small>
                  )}
                </span>
                <Switch
                  checked={checked}
                  aria-label={`${label}（${key}）`}
                  onClick={(e) => e.stopPropagation()}
                  onCheckedChange={(next) => void changeDesktopSettings('toggle', key, next)}
                />
              </div>
            );
          })}
        </div>
      </div>
    ))}
    </fieldset>
    <ConfirmDialog
      open={confirmFull}
      title="开启完全访问"
      description={`开启后所有已启用且可用的工具都会自动执行并把结果发送给模型，不弹应用内确认框、不显示「执行」按钮、不调用 AI 审核，同时允许绝对路径访问、跨目录操作和任意 PowerShell 命令；仍遵守敏感路径、系统保护与工具自身限制。默认工作目录：${defaultWorkspaceText}${defaultWorkspace ? '，该路径可能包含 Windows 用户名，会随请求发送给服务端并保存在执行记录中' : ''}${defaultWorkspaceError ? `（${defaultWorkspaceError}）` : ''}。`}
      confirmText="开启并进入完全访问"
      cancelText="取消"
      destructive
      onCancel={() => setConfirmFull(false)}
      onConfirm={() => {
        setConfirmFull(false);
        void enableFullAccess();
      }}
    />
  </>;
}
