import { useCallback, useEffect, useState } from 'react';
import {
  Cloud, Loader2, Pencil, Plus, RefreshCw, Trash2, X,
} from 'lucide-react';
import {
  createRemoteMcpServer, deleteRemoteMcpServer, listRemoteMcpServers,
  refreshRemoteMcpServer, updateRemoteMcpServer,
  type RemoteMcpServer, type SaveRemoteMcpPayload,
} from '@/lib/api/mcp';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

interface FormState {
  id: string;
  name: string;
  enabled: boolean;
  url: string;
  headersText: string;
  timeoutSecs: string;
  existingHeaderKeys: string[];
}

function emptyForm(): FormState {
  return {
    id: '',
    name: '',
    enabled: true,
    url: '',
    headersText: '',
    timeoutSecs: '30',
    existingHeaderKeys: [],
  };
}

function parseHeadersText(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

export interface RemoteMcpPanelProps {
  onChanged?: (servers: RemoteMcpServer[]) => void;
  onNotice?: (notice: { type: 'ok' | 'err'; text: string } | null) => void;
}

/** 用户级远程 HTTP MCP 服务管理面板（配置经 Gateway → DialogManager 加密托管，跨端共享）。 */
export function RemoteMcpPanel({ onChanged, onNotice }: RemoteMcpPanelProps) {
  const [servers, setServers] = useState<RemoteMcpServer[]>([]);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [formError, setFormError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await listRemoteMcpServers();
      setServers(list);
      onChanged?.(list);
    } catch (err) {
      onNotice?.({ type: 'err', text: `读取远程 MCP 列表失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setLoading(false);
    }
  }, [onChanged, onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  const openEdit = (srv: RemoteMcpServer) => {
    setFormError('');
    setForm({
      id: srv.id,
      name: srv.name,
      enabled: srv.enabled,
      url: srv.url,
      headersText: '',
      timeoutSecs: String(srv.timeout_secs || 30),
      existingHeaderKeys: srv.header_keys || [],
    });
  };

  const handleSave = async () => {
    if (!form) return;
    const name = form.name.trim();
    const url = form.url.trim();
    if (!name) {
      setFormError('请输入服务名称');
      return;
    }
    if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) {
      setFormError('请输入合法的 HTTP/HTTPS MCP 端点地址');
      return;
    }
    const timeoutSecs = Math.max(5, Math.min(300, Number(form.timeoutSecs) || 30));
    const parsedHeaders = parseHeadersText(form.headersText);
    const payload: SaveRemoteMcpPayload = {
      name,
      enabled: form.enabled,
      url,
      timeout_secs: timeoutSecs,
      ...(form.id
        ? {
          keep_existing_headers: true,
          ...(Object.keys(parsedHeaders).length > 0 ? { headers: parsedHeaders } : {}),
        }
        : { headers: parsedHeaders }),
    };

    setSaving(true);
    setFormError('');
    onNotice?.(null);
    try {
      let saved: RemoteMcpServer;
      if (form.id) {
        saved = await updateRemoteMcpServer(form.id, payload);
      } else {
        saved = await createRemoteMcpServer(payload);
      }
      // 保存后顺手尝试刷新工具清单，失败不阻塞保存。
      try {
        await refreshRemoteMcpServer(saved.id);
      } catch {
        // 错误已记录在服务端 last_error 字段
      }
      setForm(null);
      await load();
      onNotice?.({ type: 'ok', text: `已保存远程 MCP 服务「${name}」` });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (srv: RemoteMcpServer) => {
    setBusyId(`toggle:${srv.id}`);
    try {
      await updateRemoteMcpServer(srv.id, {
        name: srv.name,
        url: srv.url,
        enabled: !srv.enabled,
        timeout_secs: srv.timeout_secs,
        keep_existing_headers: true,
      });
      await load();
    } catch (err) {
      onNotice?.({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId('');
    }
  };

  const handleRefresh = async (srv: RemoteMcpServer) => {
    setBusyId(`refresh:${srv.id}`);
    onNotice?.(null);
    try {
      const updated = await refreshRemoteMcpServer(srv.id);
      await load();
      onNotice?.({ type: 'ok', text: `已刷新「${updated.name}」，共发现 ${updated.tools.length} 个工具` });
    } catch (err) {
      await load();
      onNotice?.({ type: 'err', text: `刷新失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setBusyId('');
    }
  };

  const handleDelete = async (srv: RemoteMcpServer) => {
    setBusyId(`delete:${srv.id}`);
    onNotice?.(null);
    try {
      await deleteRemoteMcpServer(srv.id);
      await load();
      onNotice?.({ type: 'ok', text: `已删除远程 MCP 服务「${srv.name}」` });
    } catch (err) {
      onNotice?.({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId('');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Cloud className="size-4 text-primary" />
            <span>远程 MCP 服务（云端）</span>
          </div>
          <p className="text-xs text-muted-foreground">
            配置按当前账号加密托管在服务端，跨端可用；在聊天输入框输入 <code className="rounded bg-muted px-1">@</code> 指定服务后，仅本轮生效。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            刷新
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => {
              setFormError('');
              setForm(emptyForm());
            }}
          >
            <Plus className="size-3.5" />
            新增服务
          </Button>
        </div>
      </div>

      {form && (
        <div className="space-y-3 rounded-xl border border-primary/40 bg-muted/20 p-4">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold text-foreground">
              {form.id ? '编辑远程 MCP 服务' : '新增远程 MCP 服务'}
            </div>
            <button
              type="button"
              onClick={() => setForm(null)}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-muted-foreground">服务名称</label>
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="例如：公司文档检索"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-muted-foreground">超时时间（秒）</label>
              <Input
                type="number"
                min={5}
                max={300}
                value={form.timeoutSecs}
                onChange={(e) => setForm({ ...form, timeoutSecs: e.target.value })}
              />
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">MCP HTTP 端点 URL</label>
            <Input
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
              placeholder="https://mcp.example.com/mcp"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">
              自定义请求头（每行一条 <code className="rounded bg-muted px-1">Key: Value</code>，服务端加密存储不回显）
            </label>
            <textarea
              value={form.headersText}
              onChange={(e) => setForm({ ...form, headersText: e.target.value })}
              placeholder={'Authorization: Bearer sk-...'}
              rows={2}
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs outline-none focus:border-primary"
            />
            {form.id && form.existingHeaderKeys.length > 0 && (
              <p className="text-[11px] text-muted-foreground">
                已保存请求头键：{form.existingHeaderKeys.join('、')}（留空保留原值，填同名键会覆盖）
              </p>
            )}
          </div>
          {formError && <p className="text-xs text-destructive">{formError}</p>}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setForm(null)}>取消</Button>
            <Button type="button" size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>
              {saving && <Loader2 className="size-3.5 animate-spin" />}
              保存并刷新工具
            </Button>
          </div>
        </div>
      )}

      {loading && servers.length === 0 ? (
        <div className="flex items-center justify-center rounded-xl border border-border py-8 text-xs text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" />
          正在加载远程 MCP 服务…
        </div>
      ) : servers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
          暂未配置远程 MCP 服务，点击「新增服务」开始接入。
        </div>
      ) : (
        <div className="space-y-2">
          {servers.map((srv) => (
            <div key={srv.id} className="rounded-xl border border-border bg-card p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{srv.name}</span>
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[10px] font-medium',
                        srv.enabled
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {srv.enabled ? '已启用' : '已停用'}
                    </span>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                      {srv.tools.length} 个工具
                    </span>
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">{srv.url}</div>
                  {srv.header_keys.length > 0 && (
                    <div className="text-[11px] text-muted-foreground">
                      请求头键：{srv.header_keys.join('、')}
                    </div>
                  )}
                  {srv.last_error && (
                    <div className="text-[11px] text-destructive">最近错误：{srv.last_error}</div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyId === `toggle:${srv.id}`}
                    onClick={() => void handleToggle(srv)}
                  >
                    {srv.enabled ? '停用' : '启用'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyId === `refresh:${srv.id}`}
                    onClick={() => void handleRefresh(srv)}
                  >
                    <RefreshCw className={cn('size-3.5', busyId === `refresh:${srv.id}` && 'animate-spin')} />
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => openEdit(srv)}>
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyId === `delete:${srv.id}`}
                    onClick={() => void handleDelete(srv)}
                    className="text-destructive hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
              {srv.tools.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border/60 pt-2">
                  {srv.tools.map((t) => (
                    <span
                      key={t.name}
                      title={t.description}
                      className="rounded-md bg-muted/70 px-2 py-0.5 text-[10px] text-foreground"
                    >
                      {t.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default RemoteMcpPanel;
