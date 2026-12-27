import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertTriangle, ArrowLeft, FileJson, FolderOpen, Globe, KeyRound, Loader2, Pencil, Plug, Plus,
  RefreshCw, SlidersHorizontal, Terminal, Trash2, Upload, type LucideIcon,
} from 'lucide-react';
import {
  deleteMcpServer, deleteStdioBinary, importStdioBinary, listMcpServers, listStdioBinaries,
  loadDesktopToolLimits, measureManifestBudget, parseMcpServersJson, refreshMcpServer,
  saveDesktopToolLimits, saveMcpServer, setMcpToolRisk,
  type DesktopToolLimits, type McpServerInput, type McpServerView, type McpTransport,
  type SecretEntry, type StdioBinaryInfo,
} from '@/desktop/mcp';
import { isDesktopHost } from '@/desktop/host';
import type { DesktopRisk } from '@/desktop/tools';
import {
  changeDesktopSettings, refreshDesktopState, useDesktopAccess,
} from '@/components/app/DesktopTools';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible } from '@/components/ui/collapsible';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

interface KvRow {
  key: string;
  value: string;
  /** 是否为已保存的键：编辑时 value 留空表示沿用原值。 */
  existing?: boolean;
}

interface ServerFormState {
  editing: boolean;
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  argsText: string;
  cwd: string;
  envRows: KvRow[];
  url: string;
  headerRows: KvRow[];
  defaultArgsText: string;
  defaultMetaText: string;
  timeoutSecs: string;
  /** 高级选项是否默认展开：打开表单时确定，之后不再跟随输入变化。 */
  advancedOpen: boolean;
}

const EMPTY_FORM: ServerFormState = {
  editing: false,
  id: '',
  name: '',
  enabled: true,
  transport: 'stdio',
  command: '',
  argsText: '',
  cwd: '',
  envRows: [],
  url: '',
  headerRows: [],
  defaultArgsText: '',
  defaultMetaText: '',
  timeoutSecs: '60',
  advancedOpen: false,
};

const RISK_LABELS: Record<DesktopRisk, string> = {
  read: '只读 (read)',
  write: '写入 (write)',
  execute: '命令 (execute)',
};

/** 单次调用超时的常用档位；不在档位内的值走自定义输入。 */
const TIMEOUT_PRESETS = [15, 30, 60, 120, 300, 600];

const TRANSPORT_OPTIONS: { id: McpTransport; label: string; desc: string; icon: LucideIcon }[] = [
  {
    id: 'stdio',
    label: '本机命令（stdio）',
    desc: '在本机启动子进程，适合 npx / uvx',
    icon: Terminal,
  },
  {
    id: 'http',
    label: '远程服务（Streamable HTTP）',
    desc: '直连远程 https 或本机回环 http 端点',
    icon: Globe,
  },
];

function toFormState(server: McpServerView): ServerFormState {
  const defaultArgsText =
    server.default_args && Object.keys(server.default_args).length > 0
      ? JSON.stringify(server.default_args, null, 2)
      : '';
  const defaultMetaText =
    server.default_meta && Object.keys(server.default_meta).length > 0
      ? JSON.stringify(server.default_meta, null, 2)
      : '';
  return {
    editing: true,
    id: server.id,
    name: server.name,
    enabled: server.enabled,
    transport: server.transport,
    command: server.command,
    argsText: server.args.join('\n'),
    cwd: server.cwd,
    envRows: server.env_keys.map((key) => ({ key, value: '', existing: true })),
    url: server.url,
    headerRows: server.header_keys.map((key) => ({ key, value: '', existing: true })),
    defaultArgsText,
    defaultMetaText,
    timeoutSecs: String(server.timeout_secs || 60),
    advancedOpen: Boolean(defaultArgsText || defaultMetaText),
  };
}

function parseJsonObjectInput(
  raw: string,
  label: string,
): { value: Record<string, unknown>; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: {}, error: `${label}必须是 JSON 对象（例如 {"project": "demo"}）` };
    }
    return { value: parsed as Record<string, unknown> };
  } catch (err) {
    return { value: {}, error: `${label} JSON 格式无效：${errorText(err)}` };
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err);
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function buildSecretEntries(rows: KvRow[], label: string): { entries: SecretEntry[]; error?: string } {
  const seen = new Set<string>();
  const entries: SecretEntry[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    const value = row.value;
    if (!key && !value.trim()) continue;
    if (!key) return { entries: [], error: `${label}存在空的键名` };
    if (seen.has(key)) return { entries: [], error: `${label}键名重复：${key}` };
    seen.add(key);
    if (!value && !row.existing) {
      return { entries: [], error: `新增的${label}「${key}」必须填写值` };
    }
    entries.push(value ? { key, value } : { key });
  }
  return { entries };
}

/** 表单分组卡片：标题 + 一句说明 + 右侧操作，内容区统一留白。 */
function Section({
  icon: Icon,
  title,
  description,
  action,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border bg-card">
      <header className="flex items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2">
          <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-foreground">{title}</h3>
            {description && (
              <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{description}</p>
            )}
          </div>
        </div>
        {action}
      </header>
      <div className="space-y-4 p-4">{children}</div>
    </section>
  );
}

/** 单个字段：标签 + 控件 + 辅助说明，控件通过 id 与标签关联。 */
function Field({
  id,
  label,
  hint,
  required = false,
  children,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  required?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} required={required}>
        {label}
      </Label>
      {children}
      {hint && <p className="text-[11px] leading-4 text-muted-foreground">{hint}</p>}
    </div>
  );
}

export interface McpConfigPanelProps {
  authorized?: boolean;
  unauthorizedReason?: string;
  onNotice?: (notice: { type: 'ok' | 'err'; text: string } | null) => void;
}

export function McpConfigPanel({
  authorized = true,
  unauthorizedReason = '',
  onNotice,
}: McpConfigPanelProps) {
  const { settings, registry, activeMode } = useDesktopAccess();
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [managedBinaries, setManagedBinaries] = useState<StdioBinaryInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState<ServerFormState | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importRefresh, setImportRefresh] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<McpServerView | null>(null);
  const [binaryDeleteTarget, setBinaryDeleteTarget] = useState<StdioBinaryInfo | null>(null);
  const [conflictState, setConflictState] = useState<{
    sourcePath: string;
    fileName: string;
    suggestedName: string;
    renameValue: string;
    error: string;
  } | null>(null);
  const [binaryBusy, setBinaryBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [toolLimits, setToolLimits] = useState<DesktopToolLimits>(() => loadDesktopToolLimits());
  const [editingLimits, setEditingLimits] = useState(false);
  const [limitToolsInput, setLimitToolsInput] = useState('');
  const [limitKbInput, setLimitKbInput] = useState('');
  /** 超时是否走自定义输入：打开表单时按已保存值是否在档位内确定。 */
  const [timeoutCustom, setTimeoutCustom] = useState(false);

  const normalizeWinPath = (p: string) => p.replace(/\//g, '\\').toLowerCase();
  const findManagedBinary = (cmd: string) => {
    const target = normalizeWinPath(cmd.trim());
    if (!target) return undefined;
    return managedBinaries.find((b) => normalizeWinPath(b.path) === target);
  };
  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  };
  const suggestIdFromFile = (fileName: string) => {
    const stem = fileName.replace(/\.[^.]+$/, '');
    const normalized = stem
      .replace(/[^A-Za-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 20);
    return normalized || 'stdio-mcp';
  };

  const loadServers = async () => {
    if (!isDesktopHost()) return;
    setLoading(true);
    try {
      const [list, bins] = await Promise.all([
        listMcpServers(),
        listStdioBinaries().catch(() => [] as StdioBinaryInfo[]),
      ]);
      setServers(list);
      setManagedBinaries(bins);
    } catch (err) {
      onNotice?.({ type: 'err', text: `读取 MCP 服务列表失败：${errorText(err)}` });
    } finally {
      setLoading(false);
    }
  };

  const applyImportedBinary = async (res: { path: string; file_name: string; size_bytes: number }) => {
    const bins = await listStdioBinaries().catch(() => managedBinaries);
    setManagedBinaries(bins);
    const stem = res.file_name.replace(/\.[^.]+$/, '');
    setForm((prev) => {
      if (!prev) {
        return {
          ...EMPTY_FORM,
          transport: 'stdio',
          command: res.path,
          id: suggestIdFromFile(res.file_name),
          name: stem,
        };
      }
      return {
        ...prev,
        command: res.path,
        id: prev.editing || prev.id.trim() ? prev.id : suggestIdFromFile(res.file_name),
        name: prev.name.trim() ? prev.name : stem,
      };
    });
    setConflictState(null);
    onNotice?.({
      type: 'ok',
      text: `已导入「${res.file_name}」（${formatSize(res.size_bytes)}）到托管目录 stdio/`,
    });
  };

  const handlePickStdioBinary = async () => {
    if (!isDesktopHost()) return;
    setFormError('');
    try {
      const selected = await invoke<string | null>('local_pick_path', { folder: false });
      const cleaned = selected?.trim();
      if (!cleaned) return;
      setBinaryBusy(true);
      const res = await importStdioBinary(cleaned, { conflict: 'ask' });
      if (res.status === 'conflict') {
        setConflictState({
          sourcePath: cleaned,
          fileName: res.file_name,
          suggestedName: res.suggested_name,
          renameValue: res.suggested_name,
          error: '',
        });
      } else {
        await applyImportedBinary(res);
      }
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setBinaryBusy(false);
    }
  };

  const handleResolveConflict = async (mode: 'overwrite' | 'rename') => {
    if (!conflictState) return;
    const targetName = mode === 'rename' ? conflictState.renameValue.trim() : conflictState.fileName;
    if (mode === 'rename' && !targetName) {
      setConflictState({ ...conflictState, error: '请输入新的文件名' });
      return;
    }
    setBinaryBusy(true);
    try {
      const res = await importStdioBinary(conflictState.sourcePath, {
        conflict: mode === 'overwrite' ? 'overwrite' : 'ask',
        targetName,
      });
      if (res.status === 'conflict') {
        setConflictState({
          ...conflictState,
          fileName: res.file_name,
          suggestedName: res.suggested_name,
          renameValue: res.suggested_name,
          error: `「${targetName}」也已存在，请换一个文件名或直接覆盖`,
        });
      } else {
        await applyImportedBinary(res);
      }
    } catch (err) {
      setConflictState({ ...conflictState, error: errorText(err) });
    } finally {
      setBinaryBusy(false);
    }
  };

  const handlePickCwd = async () => {
    if (!isDesktopHost()) return;
    try {
      const selected = await invoke<string | null>('local_pick_path', { folder: true });
      const cleaned = selected?.trim();
      if (cleaned) {
        setForm((prev) => (prev ? { ...prev, cwd: cleaned } : prev));
      }
    } catch {
      // 用户取消时静默忽略
    }
  };

  const handleDeleteBinary = async (bin: StdioBinaryInfo) => {
    setBinaryBusy(true);
    onNotice?.(null);
    try {
      await deleteStdioBinary(bin.path);
      const bins = await listStdioBinaries().catch(() => [] as StdioBinaryInfo[]);
      setManagedBinaries(bins);
      setForm((prev) => {
        if (!prev) return prev;
        if (normalizeWinPath(prev.command) === normalizeWinPath(bin.path)) {
          return { ...prev, command: '' };
        }
        return prev;
      });
      onNotice?.({ type: 'ok', text: `已删除托管程序「${bin.file_name}」` });
    } catch (err) {
      onNotice?.({ type: 'err', text: `删除托管程序失败：${errorText(err)}` });
    } finally {
      setBinaryBusy(false);
      setBinaryDeleteTarget(null);
    }
  };

  useEffect(() => {
    void loadServers();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isDesktopHost()) {
    return <p className="text-xs text-muted-foreground">请在桌面应用中管理本机 MCP 服务。</p>;
  }

  const budget = measureManifestBudget(registry, settings.tools, activeMode, [], toolLimits);

  const openCreate = () => {
    setForm({ ...EMPTY_FORM });
    setFormError('');
    setTimeoutCustom(false);
    onNotice?.(null);
  };

  const openEdit = (server: McpServerView) => {
    setForm(toFormState(server));
    setFormError('');
    setTimeoutCustom(!TIMEOUT_PRESETS.includes(server.timeout_secs || 60));
    onNotice?.(null);
  };

  const handleSave = async (refresh: boolean) => {
    if (!form) return;
    setFormError('');
    onNotice?.(null);

    const id = form.id.trim();
    if (!/^[A-Za-z0-9-]{1,20}$/.test(id)) {
      setFormError('服务 ID 须为 1–20 位字母、数字或连字符（-）');
      return;
    }
    const name = form.name.trim();
    if (!name || name.length > 64) {
      setFormError('服务名称须为 1–64 个字符');
      return;
    }
    const timeoutSecs = Number(form.timeoutSecs.trim() || '60');
    if (!Number.isInteger(timeoutSecs) || timeoutSecs < 1 || timeoutSecs > 600) {
      setFormError('超时时间须为 1–600 之间的整数（秒）');
      return;
    }

    let env: SecretEntry[] = [];
    let headers: SecretEntry[] = [];
    if (form.transport === 'stdio') {
      if (!form.command.trim()) {
        setFormError('stdio 传输必须填写启动命令');
        return;
      }
      const parsedEnv = buildSecretEntries(form.envRows, '环境变量');
      if (parsedEnv.error) {
        setFormError(parsedEnv.error);
        return;
      }
      env = parsedEnv.entries;
    } else {
      if (!form.url.trim()) {
        setFormError('HTTP 传输必须填写服务 URL');
        return;
      }
      const parsedHeaders = buildSecretEntries(form.headerRows, '请求头');
      if (parsedHeaders.error) {
        setFormError(parsedHeaders.error);
        return;
      }
      headers = parsedHeaders.entries;
    }

    const args = form.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const parsedDefaultArgs = parseJsonObjectInput(form.defaultArgsText, '固定入参');
    if (parsedDefaultArgs.error) {
      setFormError(parsedDefaultArgs.error);
      return;
    }
    const parsedDefaultMeta = parseJsonObjectInput(form.defaultMetaText, '固定元数据');
    if (parsedDefaultMeta.error) {
      setFormError(parsedDefaultMeta.error);
      return;
    }

    const input: McpServerInput = {
      id,
      name,
      enabled: form.enabled,
      transport: form.transport,
      command: form.transport === 'stdio' ? form.command.trim() : '',
      args: form.transport === 'stdio' ? args : [],
      cwd: form.transport === 'stdio' ? form.cwd.trim() : '',
      env,
      url: form.transport === 'http' ? form.url.trim() : '',
      headers,
      default_args: parsedDefaultArgs.value,
      default_meta: parsedDefaultMeta.value,
      timeout_secs: timeoutSecs,
    };

    setSaving(true);
    try {
      await saveMcpServer(input, refresh);
      await Promise.all([loadServers(), refreshDesktopState()]);
      setForm(null);
      onNotice?.({
        type: 'ok',
        text: refresh && form.enabled ? `已保存并刷新 MCP 服务「${name}」` : `已保存 MCP 服务「${name}」`,
      });
    } catch (err) {
      // 若配置已保存但刷新连接失败，仍重新拉取列表让用户看到记录与错误原因。
      await Promise.all([loadServers(), refreshDesktopState()]);
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (server: McpServerView, nextEnabled: boolean) => {
    setBusyId(`toggle:${server.id}`);
    onNotice?.(null);
    try {
      const input: McpServerInput = {
        id: server.id,
        name: server.name,
        enabled: nextEnabled,
        transport: server.transport,
        command: server.command,
        args: server.args,
        cwd: server.cwd,
        env: server.env_keys.map((key) => ({ key })),
        url: server.url,
        headers: server.header_keys.map((key) => ({ key })),
        default_args: server.default_args || {},
        default_meta: server.default_meta || {},
        timeout_secs: server.timeout_secs,
      };
      await saveMcpServer(input, false);
      await Promise.all([loadServers(), refreshDesktopState()]);
    } catch (err) {
      onNotice?.({ type: 'err', text: `更新服务状态失败：${errorText(err)}` });
    } finally {
      setBusyId('');
    }
  };

  const handleRefresh = async (server: McpServerView) => {
    setBusyId(`refresh:${server.id}`);
    onNotice?.(null);
    try {
      const updated = await refreshMcpServer(server.id);
      await Promise.all([loadServers(), refreshDesktopState()]);
      const available = updated.tools.filter((t) => t.available).length;
      onNotice?.({
        type: 'ok',
        text: `已刷新「${server.name}」：发现 ${updated.tools.length} 个工具（可用 ${available} 个）`,
      });
    } catch (err) {
      await loadServers();
      onNotice?.({ type: 'err', text: `刷新「${server.name}」失败：${errorText(err)}` });
    } finally {
      setBusyId('');
    }
  };

  const handleDelete = async (server: McpServerView) => {
    setBusyId(`delete:${server.id}`);
    onNotice?.(null);
    try {
      const next = await deleteMcpServer(server.id);
      setServers(next);
      await refreshDesktopState();
      onNotice?.({ type: 'ok', text: `已删除 MCP 服务「${server.name}」` });
    } catch (err) {
      onNotice?.({ type: 'err', text: `删除失败：${errorText(err)}` });
    } finally {
      setBusyId('');
      setDeleteTarget(null);
    }
  };

  const handleRiskChange = async (serverId: string, rawName: string, risk: DesktopRisk) => {
    setBusyId(`risk:${serverId}:${rawName}`);
    onNotice?.(null);
    try {
      await setMcpToolRisk(serverId, rawName, risk);
      await Promise.all([loadServers(), refreshDesktopState()]);
    } catch (err) {
      onNotice?.({ type: 'err', text: `更新风险等级失败：${errorText(err)}` });
    } finally {
      setBusyId('');
    }
  };

  const handleImportJson = async () => {
    setImportError('');
    onNotice?.(null);
    let items: McpServerInput[];
    try {
      items = parseMcpServersJson(importText);
    } catch (err) {
      setImportError(errorText(err));
      return;
    }
    setImporting(true);
    const okNames: string[] = [];
    const failed: string[] = [];
    try {
      for (const item of items) {
        try {
          await saveMcpServer(item, importRefresh);
          okNames.push(item.name);
        } catch (err) {
          failed.push(`${item.name}：${errorText(err)}`);
        }
      }
      await Promise.all([loadServers(), refreshDesktopState()]);
      if (failed.length === 0) {
        setImportOpen(false);
        setImportText('');
        onNotice?.({
          type: 'ok',
          text: `已导入 ${okNames.length} 个 MCP 服务（${okNames.join('、')}）`,
        });
      } else {
        setImportError(
          `成功 ${okNames.length} 个，失败 ${failed.length} 个：${failed.join('；')}`,
        );
      }
    } finally {
      setImporting(false);
    }
  };

  if (importOpen) {
    let preview: McpServerInput[] = [];
    let previewError = '';
    if (importText.trim()) {
      try {
        preview = parseMcpServersJson(importText);
      } catch (err) {
        previewError = errorText(err);
      }
    }
    const existingIds = new Set(servers.map((s) => s.id));

    return (
      <div className="space-y-4 text-xs">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => { setImportOpen(false); setImportError(''); }}
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            返回列表
          </button>
          <span className="text-xs font-semibold text-foreground">从 JSON 导入 MCP 服务</span>
        </div>

        <p className="text-muted-foreground">
          支持粘贴标准 <code className="font-mono">mcpServers</code> / <code className="font-mono">servers</code> JSON（如 Claude Desktop / Cursor / VS Code 格式），自动识别 <code className="font-mono">stdio</code> 与 Streamable HTTP；同名 ID 将覆盖更新。
        </p>

        {importError && (
          <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive">
            {importError}
          </div>
        )}

        <Textarea
          rows={10}
          value={importText}
          onChange={(e) => { setImportText(e.target.value); setImportError(''); }}
          placeholder={`{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\\\work"],\n      "env": { "NODE_ENV": "production" }\n    },\n    "remote-docs": {\n      "url": "https://mcp.example.com/mcp",\n      "headers": { "Authorization": "Bearer YOUR_TOKEN" },\n      "default_args": { "project": "demo" }\n    }\n  }\n}`}
          className="font-mono text-xs"
        />

        {previewError && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-700 dark:text-amber-300">
            解析提示：{previewError}
          </div>
        )}

        {preview.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-border bg-muted/25 p-3">
            <div className="font-medium text-foreground">已识别 {preview.length} 个服务</div>
            <div className="divide-y divide-border/70">
              {preview.map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-foreground">{item.name}</span>
                      <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {item.id}
                      </span>
                      <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] uppercase text-primary">
                        {item.transport}
                      </span>
                      {existingIds.has(item.id) && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                          覆盖已有
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {item.transport === 'stdio'
                        ? [item.command, ...item.args].join(' ')
                        : item.url}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
          <span className="font-medium text-foreground">导入后自动连接并刷新工具列表</span>
          <Switch
            checked={importRefresh}
            aria-label="导入后自动连接并刷新工具列表"
            onCheckedChange={setImportRefresh}
          />
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button type="button" variant="outline" disabled={importing} onClick={() => setImportOpen(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={importing || preview.length === 0}
            onClick={() => void handleImportJson()}
          >
            {importing ? <Loader2 className="size-3.5 animate-spin" /> : null}
            确认导入{preview.length > 0 ? `（${preview.length} 个）` : ''}
          </Button>
        </div>
      </div>
    );
  }

  const stdioDialogs = (
    <>
      <ConfirmDialog
        open={Boolean(binaryDeleteTarget)}
        title="删除托管程序"
        description={
          binaryDeleteTarget
            ? `确定从 stdio/ 托管目录中删除「${binaryDeleteTarget.file_name}」吗？这不会影响你电脑上的原始文件；若已有 MCP 服务引用该路径，删除后将无法启动。`
            : ''
        }
        confirmText="删除"
        cancelText="取消"
        destructive
        onCancel={() => setBinaryDeleteTarget(null)}
        onConfirm={() => {
          if (binaryDeleteTarget) void handleDeleteBinary(binaryDeleteTarget);
        }}
      />

      {conflictState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-5 shadow-xl space-y-4">
            <div>
              <h4 className="text-sm font-semibold text-foreground">发现同名托管程序</h4>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                托管目录 <code className="font-mono">stdio/</code> 中已存在{' '}
                <code className="font-mono text-foreground">{conflictState.fileName}</code>。
                请选择直接覆盖（升级时建议先停止对应 MCP 服务），或重命名后导入。
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="stdio-rename-input">重命名文件名</Label>
              <Input
                id="stdio-rename-input"
                value={conflictState.renameValue}
                onChange={(e) => setConflictState({ ...conflictState, renameValue: e.target.value, error: '' })}
                className="font-mono text-xs"
              />
              {conflictState.error && (
                <p className="text-[11px] text-destructive">{conflictState.error}</p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={binaryBusy}
                onClick={() => setConflictState(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={binaryBusy}
                onClick={() => void handleResolveConflict('overwrite')}
              >
                覆盖已有文件
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={binaryBusy}
                onClick={() => void handleResolveConflict('rename')}
              >
                {binaryBusy && <Loader2 className="size-3.5 animate-spin" />}
                重命名导入
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  if (form) {
    const isStdio = form.transport === 'stdio';
    const kvRows = isStdio ? form.envRows : form.headerRows;
    const setKvRows = (next: KvRow[]) =>
      setForm((prev) => (prev ? (isStdio ? { ...prev, envRows: next } : { ...prev, headerRows: next }) : prev));

    const argsPreview = form.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const previewLine = isStdio
      ? [form.command.trim(), ...argsPreview].filter(Boolean).join(' ')
      : form.url.trim();
    const kvLabel = isStdio ? '环境变量' : '请求头';
    const timeoutNum = Number(form.timeoutSecs.trim());
    const showCustomTimeout = timeoutCustom || !TIMEOUT_PRESETS.includes(timeoutNum);
    const closeForm = () => { setForm(null); setFormError(''); };

    return (
      <div className="space-y-4">
        <div className="space-y-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={closeForm}
            className="-ml-2 h-7 px-2 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            返回列表
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {form.editing ? '编辑 MCP 服务' : '添加 MCP 服务'}
            </h3>
            {form.editing && (
              <Badge variant="secondary" size="sm" className="font-mono">
                {form.id}
              </Badge>
            )}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            配置与密钥只保存在本机，工具由桌面端直连并在本机执行。
          </p>
        </div>

        {formError && (
          <Alert
            variant="destructive"
            className="p-3 text-xs [&>svg]:left-3 [&>svg]:top-3 [&>svg~*]:pl-6"
          >
            <AlertTriangle className="size-3.5" />
            <AlertDescription className="text-xs leading-5">{formError}</AlertDescription>
          </Alert>
        )}

        <Section
          icon={Plug}
          title="基本信息"
          description="服务 ID 会成为工具名前缀，保存后不可修改。"
        >
          <div className="grid grid-cols-2 gap-3">
            <Field
              id="mcp-id"
              label="服务 ID"
              required
              hint={
                <>
                  1–20 位字母、数字或连字符；工具登记为{' '}
                  <code className="font-mono">mcp__{form.id.trim() || '服务 ID'}__工具名</code>
                </>
              }
            >
              <Input
                id="mcp-id"
                value={form.id}
                disabled={form.editing}
                onChange={(e) => setForm({ ...form, id: e.target.value })}
                placeholder="github-mcp"
                maxLength={20}
                className="font-mono"
              />
            </Field>
            <Field
              id="mcp-name"
              label="显示名称"
              required
              hint="工具说明会以 [MCP:名称] 作为前缀"
            >
              <Input
                id="mcp-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="GitHub MCP"
                maxLength={64}
              />
            </Field>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">启用该服务</div>
              <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                保存后可在服务列表中随时开关
              </p>
            </div>
            <Switch
              checked={form.enabled}
              aria-label="启用该服务"
              onCheckedChange={(enabled) => setForm({ ...form, enabled })}
            />
          </div>
        </Section>

        <Section
          icon={isStdio ? Terminal : Globe}
          title="连接方式"
          description={
            isStdio
              ? '桌面端在本机启动子进程，通过 stdio 与它通信'
              : '桌面端直连远程端点，只有回环地址允许 http'
          }
        >
          <div role="radiogroup" aria-label="传输方式" className="grid grid-cols-2 gap-2.5">
            {TRANSPORT_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = form.transport === opt.id;
              return (
                <Button
                  key={opt.id}
                  type="button"
                  variant="outline"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setForm({ ...form, transport: opt.id })}
                  className={cn(
                    'h-auto w-full items-start justify-start gap-2.5 whitespace-normal rounded-xl p-3 text-left',
                    active &&
                      'border-primary bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary',
                  )}
                >
                  <Icon className="mt-0.5 shrink-0" />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold">{opt.label}</span>
                    <span className="mt-0.5 block text-[11px] font-normal leading-4 text-muted-foreground">
                      {opt.desc}
                    </span>
                  </span>
                </Button>
              );
            })}
          </div>

          {isStdio ? (
            <>
              <Field
                id="mcp-command"
                label="启动命令"
                required
                hint="按 PATH 解析 npx / uvx / node，也可点击右侧「导入程序」将可执行文件托管至应用数据目录 stdio/"
              >
                <div className="flex items-center gap-2">
                  <Input
                    id="mcp-command"
                    value={form.command}
                    onChange={(e) => setForm({ ...form, command: e.target.value })}
                    placeholder="npx"
                    className="font-mono"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={binaryBusy}
                    onClick={() => void handlePickStdioBinary()}
                    className="shrink-0 border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                  >
                    {binaryBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                    导入程序
                  </Button>
                </div>
                {(() => {
                  const managed = findManagedBinary(form.command);
                  if (!managed) return null;
                  return (
                    <div className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 px-2.5 py-1 text-[11px]">
                      <span className="truncate text-primary">
                        已托管：{managed.file_name}（{formatSize(managed.size_bytes)}）
                      </span>
                      <button
                        type="button"
                        onClick={() => setBinaryDeleteTarget(managed)}
                        className="shrink-0 text-destructive hover:underline"
                      >
                        删除程序
                      </button>
                    </div>
                  );
                })()}
              </Field>
              <Field id="mcp-args" label="命令参数" hint="每行一个参数，按顺序传入">
                <Textarea
                  id="mcp-args"
                  rows={3}
                  value={form.argsText}
                  onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                  placeholder={'-y\n@modelcontextprotocol/server-filesystem\nC:\\Users\\Alice\\Documents'}
                  className="font-mono text-xs"
                />
              </Field>
              <Field id="mcp-cwd" label="工作目录（可选）" hint="留空则继承应用当前目录">
                <div className="flex items-center gap-2">
                  <Input
                    id="mcp-cwd"
                    value={form.cwd}
                    onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                    placeholder="C:\\Users\\Alice\\Documents"
                    className="font-mono"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handlePickCwd()}
                    className="shrink-0"
                  >
                    <FolderOpen className="size-3.5" />
                    选择目录
                  </Button>
                </div>
              </Field>
            </>
          ) : (
            <Field
              id="mcp-url"
              label="服务 URL"
              required
              hint="远程地址必须使用 https，仅回环地址允许 http；禁止重定向以防请求头泄露"
            >
              <Input
                id="mcp-url"
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
                placeholder="https://mcp.example.com/mcp"
                className="font-mono"
              />
            </Field>
          )}

          {/* 连接预览：把实际会执行的命令行 / 端点摊开，参数写错能当场看出来 */}
          <div className="rounded-lg border border-border bg-surface-sunken px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>连接预览</span>
              <Badge variant="outline" size="sm">
                {isStdio ? 'stdio' : 'Streamable HTTP'}
              </Badge>
              {kvRows.length > 0 && (
                <Badge variant="secondary" size="sm">
                  {kvRows.length} 个{kvLabel}
                </Badge>
              )}
              {isStdio && form.cwd.trim() && (
                <Badge variant="secondary" size="sm" className="max-w-full truncate font-mono">
                  cwd {form.cwd.trim()}
                </Badge>
              )}
            </div>
            <div className="mt-1.5 break-all font-mono text-xs leading-5 text-foreground">
              {previewLine ? (
                isStdio ? (
                  <>
                    <span aria-hidden className="select-none text-primary">
                      ${' '}
                    </span>
                    {previewLine}
                  </>
                ) : (
                  previewLine
                )
              ) : (
                <span className="font-sans text-muted-foreground">
                  {isStdio
                    ? '填写启动命令后，这里显示实际执行的命令行'
                    : '填写服务 URL 后，这里显示实际连接的端点'}
                </span>
              )}
            </div>
          </div>
        </Section>

        <Section
          icon={KeyRound}
          title={kvLabel}
          description={`${
            isStdio ? '变量值' : '令牌'
          }只保存在本机，保存后不再回显；已保存的键留空表示沿用原值`}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setKvRows([...kvRows, { key: '', value: '' }])}
            >
              <Plus className="size-3.5" />
              添加一项
            </Button>
          }
        >
          {kvRows.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[11px] text-muted-foreground">
              还没有{kvLabel}。{isStdio ? '例如 GITHUB_TOKEN、NODE_ENV。' : '例如 Authorization。'}
            </p>
          ) : (
            <div className="space-y-2">
              <div aria-hidden className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="w-44 shrink-0">键名</span>
                <span className="flex-1">值</span>
                <span className="size-8 shrink-0" />
              </div>
              {kvRows.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <Input
                    value={row.key}
                    aria-label={`${kvLabel}键名`}
                    onChange={(e) => {
                      const next = [...kvRows];
                      next[idx] = { ...row, key: e.target.value, existing: false };
                      setKvRows(next);
                    }}
                    placeholder={isStdio ? 'GITHUB_TOKEN' : 'Authorization'}
                    className="w-44 shrink-0 font-mono"
                  />
                  <Input
                    type="password"
                    value={row.value}
                    aria-label={`${kvLabel}值`}
                    onChange={(e) => {
                      const next = [...kvRows];
                      next[idx] = { ...row, value: e.target.value };
                      setKvRows(next);
                    }}
                    placeholder={row.existing ? '已保存，留空沿用原值' : '填写值'}
                    className="flex-1 font-mono"
                  />
                  <Tip label="删除此项">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="删除此项"
                      onClick={() => setKvRows(kvRows.filter((_, i) => i !== idx))}
                      className="size-8 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 />
                    </Button>
                  </Tip>
                </div>
              ))}
            </div>
          )}
        </Section>

        <Collapsible
          defaultOpen={form.advancedOpen}
          className="rounded-xl border border-border bg-card"
          summaryClassName="px-4 py-3"
          trigger={
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <SlidersHorizontal className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground">高级选项</div>
                <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                  固定入参、固定元数据与单次调用超时（可选，仅存本机）
                </p>
              </div>
            </div>
          }
        >
          <div className="space-y-4 border-t border-border/70 p-4">
            <p className="text-[11px] leading-4 text-muted-foreground">
              调用 <code className="font-mono">tools/call</code> 时自动注入：固定入参并入{' '}
              <code className="font-mono">arguments</code> 并覆盖模型同名参数；固定元数据并入{' '}
              <code className="font-mono">_meta</code>（不覆盖{' '}
              <code className="font-mono">ihub/operation_id</code>）。敏感凭据请优先用{kvLabel}。
            </p>
            <Field
              id="mcp-default-args"
              label="固定入参 JSON（default_args）"
              hint='例如 {"project": "demo", "limit": 20}'
            >
              <Textarea
                id="mcp-default-args"
                rows={3}
                value={form.defaultArgsText}
                onChange={(e) => setForm({ ...form, defaultArgsText: e.target.value })}
                placeholder='{"project": "demo", "limit": 20}'
                className="font-mono text-xs"
              />
            </Field>
            <Field
              id="mcp-default-meta"
              label="固定元数据 JSON（default_meta）"
              hint='例如 {"client": "ihub-desktop"}'
            >
              <Textarea
                id="mcp-default-meta"
                rows={2}
                value={form.defaultMetaText}
                onChange={(e) => setForm({ ...form, defaultMetaText: e.target.value })}
                placeholder='{"client": "ihub-desktop"}'
                className="font-mono text-xs"
              />
            </Field>
            <Field id="mcp-timeout" label="单次调用超时" hint="1–600 秒，超时后本次工具调用失败">
              <div className="flex items-center gap-2">
                <Select
                  value={showCustomTimeout ? 'custom' : String(timeoutNum)}
                  onValueChange={(next) => {
                    if (next === 'custom') {
                      setTimeoutCustom(true);
                      return;
                    }
                    setTimeoutCustom(false);
                    setForm({ ...form, timeoutSecs: next });
                  }}
                >
                  <SelectTrigger id="mcp-timeout" className="w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TIMEOUT_PRESETS.map((sec) => (
                      <SelectItem key={sec} value={String(sec)}>
                        {sec} 秒
                      </SelectItem>
                    ))}
                    <SelectItem value="custom">自定义…</SelectItem>
                  </SelectContent>
                </Select>
                {showCustomTimeout && (
                  <Input
                    value={form.timeoutSecs}
                    inputMode="numeric"
                    aria-label="自定义超时秒数"
                    onChange={(e) => setForm({ ...form, timeoutSecs: e.target.value })}
                    placeholder="1–600"
                    className="w-28 font-mono"
                  />
                )}
              </div>
            </Field>
          </div>
        </Collapsible>

        {/* sticky 的贴边位置相对滚动容器内容盒（不含 p-5 内边距），容器的底部内边距会被滚动内容穿过；
            用 bottom-[-20px] 把操作栏向下多贴 20px 盖住这一截，背景保持不透明。 */}
        <div className="sticky bottom-[-20px] z-10 -mx-5 -mb-5 flex items-center justify-end gap-2 border-t border-border bg-background px-5 py-3">
          <Button type="button" variant="ghost" disabled={saving} onClick={closeForm}>
            取消
          </Button>
          <Button type="button" variant="outline" disabled={saving} onClick={() => void handleSave(false)}>
            仅保存
          </Button>
          <Button type="button" variant="primary" disabled={saving} onClick={() => void handleSave(true)}>
            {saving ? <Loader2 className="animate-spin" /> : null}
            保存并刷新工具
          </Button>
        </div>
        {stdioDialogs}
      </div>
    );
  }

  return (
    <div className="space-y-4 text-xs">
      {!authorized && (
        <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 leading-5 text-amber-700 dark:text-amber-300">
          {unauthorizedReason || '当前账号未开通本机工具权限，MCP 工具开关开启也不会发送给模型。'}
        </p>
      )}

      {/* 清单上限提示条 */}
      <div
        className={cn(
          'space-y-2 rounded-xl border px-3.5 py-2.5',
          budget.overTools || budget.overBytes
            ? 'border-destructive/40 bg-destructive/10 text-destructive'
            : 'border-border bg-muted/25 text-muted-foreground',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {(budget.overTools || budget.overBytes) && <AlertTriangle className="size-3.5 shrink-0" />}
            <span>
              基础清单（仅内置工具，MCP 仅在 @ 指定时计入）：
              <strong className="mx-1 font-mono text-foreground">{budget.count} / {budget.maxTools}</strong>
              个工具 ·
              <strong className="mx-1 font-mono text-foreground">{fmtBytes(budget.bytes)} / {Math.round(budget.maxBytes / 1024)} KiB</strong>
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            onClick={() => {
              if (!editingLimits) {
                setLimitToolsInput(String(toolLimits.maxTools));
                setLimitKbInput(String(Math.round(toolLimits.maxBytes / 1024)));
              }
              setEditingLimits((v) => !v);
            }}
          >
            {editingLimits ? '收起' : '调整上限'}
          </Button>
        </div>
        {(budget.overTools || budget.overBytes) && (
          <div className="font-medium">已超出本机提示上限；发送前仍会按当前模型输入 Token 上限拦截超限请求</div>
        )}
        {editingLimits && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2 text-[11px]">
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <span>工具数上限</span>
              <Input
                value={limitToolsInput}
                onChange={(e) => setLimitToolsInput(e.target.value)}
                className="h-7 w-20 font-mono text-xs"
              />
            </label>
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <span>字节上限 (KiB)</span>
              <Input
                value={limitKbInput}
                onChange={(e) => setLimitKbInput(e.target.value)}
                className="h-7 w-20 font-mono text-xs"
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="primary"
              className="h-7 px-2.5 text-[11px]"
              onClick={() => {
                const next = saveDesktopToolLimits({
                  maxTools: Number(limitToolsInput),
                  maxBytes: Number(limitKbInput) * 1024,
                });
                setToolLimits(next);
                setEditingLimits(false);
                onNotice?.({
                  type: 'ok',
                  text: `已更新本机清单上限：${next.maxTools} 个工具 / ${Math.round(next.maxBytes / 1024)} KiB`,
                });
              }}
            >
              保存
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-2.5">
        <p className="text-[11px] leading-5 text-muted-foreground">
          MCP 服务由桌面端直连并在本机执行，配置与密钥仅保存在本机，不会上传到服务端。新发现的工具默认关闭且按高风险（execute）登记。
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={binaryBusy}
            onClick={() => void handlePickStdioBinary()}
            className="border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
          >
            {binaryBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            导入程序
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => { setImportOpen(true); setImportError(''); onNotice?.(null); }}
          >
            <FileJson className="size-3.5" />
            导入 JSON
          </Button>
          <Button size="sm" variant="primary" onClick={openCreate}>
            <Plus className="size-3.5" />
            添加 MCP 服务
          </Button>
        </div>
      </div>

      {loading && servers.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在加载 MCP 服务…
        </div>
      ) : servers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-8 text-center text-muted-foreground">
          <Plug className="mx-auto mb-2 size-6 opacity-50" />
          <div>尚未添加任何 MCP 服务</div>
          <div className="mt-1 text-[11px]">支持本机 stdio 命令与远程 Streamable HTTP 端点</div>
        </div>
      ) : (
        <div className="space-y-3">
          {servers.map((server) => {
            const isRefreshing = busyId === `refresh:${server.id}`;
            const isToggling = busyId === `toggle:${server.id}`;
            const availableCount = server.tools.filter((t) => t.available).length;
            return (
              <div key={server.id} className="rounded-xl border border-border bg-background p-3.5 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{server.name}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {server.id}
                      </span>
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium uppercase text-primary">
                        {server.transport}
                      </span>
                      {server.transport === 'stdio' && findManagedBinary(server.command) && (
                        <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          已托管
                        </span>
                      )}
                      <span className="text-[11px] text-muted-foreground">
                        {availableCount} / {server.tools.length} 个工具可用
                      </span>
                    </div>
                    <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                      {server.transport === 'stdio'
                        ? [server.command, ...server.args].join(' ')
                        : server.url}
                    </div>
                    {(server.env_keys.length > 0 ||
                      server.header_keys.length > 0 ||
                      Object.keys(server.default_args || {}).length > 0 ||
                      Object.keys(server.default_meta || {}).length > 0) && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {(server.transport === 'stdio' ? server.env_keys : server.header_keys).map((k) => (
                          <span key={k} className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {k}=••••
                          </span>
                        ))}
                        {Object.keys(server.default_args || {}).length > 0 && (
                          <span className="rounded border border-primary/25 bg-primary/5 px-1.5 py-0.5 text-[10px] text-primary">
                            固定入参 {Object.keys(server.default_args).length} 项
                          </span>
                        )}
                        {Object.keys(server.default_meta || {}).length > 0 && (
                          <span className="rounded border border-primary/25 bg-primary/5 px-1.5 py-0.5 text-[10px] text-primary">
                            固定元数据 {Object.keys(server.default_meta).length} 项
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Switch
                      checked={server.enabled}
                      disabled={isToggling}
                      aria-label={`启用 ${server.name}`}
                      onCheckedChange={(next) => void handleToggleEnabled(server, next)}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isRefreshing}
                      onClick={() => void handleRefresh(server)}
                      title="连接并刷新工具列表"
                    >
                      <RefreshCw className={cn('size-3.5', isRefreshing && 'animate-spin')} />
                      刷新
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => openEdit(server)} title="编辑服务">
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setDeleteTarget(server)}
                      title="删除服务"
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>

                {server.last_error && (
                  <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                    最近错误：{server.last_error}
                  </div>
                )}

                {server.tools.length > 0 && (
                  <div className="divide-y divide-border/70 rounded-lg border border-border/80">
                    {server.tools.map((tool) => {
                      const enabled = tool.available && settings.tools.includes(tool.name);
                      const riskBusy = busyId === `risk:${server.id}:${tool.raw_name}`;
                      return (
                        <div key={`${server.id}:${tool.raw_name}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium text-foreground">{tool.raw_name}</span>
                              {tool.available && (
                                <span className="font-mono text-[10px] text-muted-foreground">{tool.name}</span>
                              )}
                              {tool.read_only_hint && (
                                <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                                  服务端标注只读
                                </span>
                              )}
                              {!tool.available && (
                                <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive">
                                  不可用
                                </span>
                              )}
                            </div>
                            {tool.available ? (
                              <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{tool.description}</div>
                            ) : (
                              <div className="mt-0.5 text-[11px] text-destructive">{tool.unavailable_reason}</div>
                            )}
                          </div>

                          {tool.available && (
                            <div className="flex items-center gap-2 shrink-0">
                              <Select
                                value={tool.risk}
                                disabled={riskBusy}
                                onValueChange={(next) =>
                                  void handleRiskChange(server.id, tool.raw_name, next as DesktopRisk)
                                }
                              >
                                <SelectTrigger aria-label={`${tool.raw_name} 风险等级`} className="h-7 w-32 text-[11px]">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="read">{RISK_LABELS.read}</SelectItem>
                                  <SelectItem value="write">{RISK_LABELS.write}</SelectItem>
                                  <SelectItem value="execute">{RISK_LABELS.execute}</SelectItem>
                                </SelectContent>
                              </Select>
                              <Switch
                                checked={enabled}
                                disabled={!server.enabled}
                                aria-label={`启用工具 ${tool.raw_name}`}
                                onCheckedChange={(next) => void changeDesktopSettings('toggle', tool.name, next)}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {managedBinaries.length > 0 && (
        <div className="rounded-xl border border-border bg-background p-3.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">
              已托管的 stdio 程序（{managedBinaries.length}）
            </span>
            <span className="text-[11px] text-muted-foreground">
              位于应用数据目录 stdio/，仅影响托管副本
            </span>
          </div>
          <div className="divide-y divide-border/70">
            {managedBinaries.map((bin) => {
              const usedBy = servers.filter(
                (s) => s.transport === 'stdio' && normalizeWinPath(s.command) === normalizeWinPath(bin.path),
              );
              return (
                <div key={bin.path} className="flex items-center justify-between gap-2 py-1.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono font-medium text-foreground">{bin.file_name}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">{formatSize(bin.size_bytes)}</span>
                      {usedBy.length > 0 && (
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0 text-[10px] text-muted-foreground">
                          被 {usedBy.map((s) => s.name).join('、')} 使用
                        </span>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={binaryBusy}
                    onClick={() => setBinaryDeleteTarget(bin)}
                    className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                    删除
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除 MCP 服务"
        description={
          deleteTarget
            ? `确定删除 MCP 服务「${deleteTarget.name}」（${deleteTarget.id}）吗？这将断开本机连接并移除该服务下所有工具开关。`
            : ''
        }
        confirmText="删除"
        cancelText="取消"
        destructive
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) void handleDelete(deleteTarget);
        }}
      />

      {stdioDialogs}
    </div>
  );
}

export default McpConfigPanel;
