import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Loader2, Pencil, Trash2, Upload } from 'lucide-react';
import {
  deleteCustomTool, importCustomToolBinary, listCustomTools, saveCustomTool,
  type CustomToolConfig,
} from '@/desktop/customTools';
import { isDesktopHost } from '@/desktop/host';
import type { DesktopRisk } from '@/desktop/tools';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

interface FormState {
  id: string;
  label: string;
  description: string;
  binary_path: string;
  argsText: string;
  schemaText: string;
  risk: DesktopRisk;
  timeoutSecs: string;
  cwd: string;
}

const EMPTY_FORM: FormState = {
  id: '',
  label: '',
  description: '',
  binary_path: '',
  argsText: '',
  schemaText: '',
  risk: 'execute',
  timeoutSecs: '60',
  cwd: '',
};

function suggestId(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 32) || 'custom_tool';
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return String(err);
}

export function CustomToolsSection({ onChanged }: { onChanged: () => Promise<void> | void }) {
  const [tools, setTools] = useState<CustomToolConfig[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CustomToolConfig | null>(null);
  const [conflict, setConflict] = useState<{
    sourcePath: string;
    fileName: string;
    suggestedName: string;
    renameValue: string;
    error: string;
  } | null>(null);

  const load = async () => {
    if (!isDesktopHost()) return;
    try {
      setTools(await listCustomTools());
    } catch {
      // 忽略初始化读取失败
    }
  };

  useEffect(() => {
    void load();
  }, []);

  if (!isDesktopHost()) return null;

  const applyImported = (path: string, fileName: string) => {
    const stem = fileName.replace(/\.[^.]+$/, '');
    setForm((prev) => ({
      ...(prev ?? EMPTY_FORM),
      binary_path: path,
      id: prev?.id.trim() ? prev.id : suggestId(fileName),
      label: prev?.label.trim() ? prev.label : stem,
    }));
    setConflict(null);
    setNotice({ type: 'ok', text: `已导入「${fileName}」到托管目录 tools/` });
  };

  const handlePickBinary = async () => {
    setNotice(null);
    try {
      const selected = await invoke<string | null>('local_pick_path', { folder: false });
      const cleaned = selected?.trim();
      if (!cleaned) return;
      setBusy(true);
      const res = await importCustomToolBinary(cleaned, { conflict: 'ask' });
      if (res.status === 'conflict') {
        setConflict({
          sourcePath: cleaned,
          fileName: res.file_name,
          suggestedName: res.suggested_name,
          renameValue: res.suggested_name,
          error: '',
        });
      } else {
        applyImported(res.path, res.file_name);
      }
    } catch (err) {
      setNotice({ type: 'err', text: errText(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleResolveConflict = async (mode: 'overwrite' | 'rename') => {
    if (!conflict) return;
    const name = mode === 'rename' ? conflict.renameValue.trim() : conflict.fileName;
    if (mode === 'rename' && !name) {
      setConflict({ ...conflict, error: '请输入新文件名' });
      return;
    }
    setBusy(true);
    try {
      const res = await importCustomToolBinary(conflict.sourcePath, {
        conflict: mode === 'overwrite' ? 'overwrite' : 'ask',
        targetName: name,
      });
      if (res.status === 'conflict') {
        setConflict({
          ...conflict,
          fileName: res.file_name,
          suggestedName: res.suggested_name,
          renameValue: res.suggested_name,
          error: `「${name}」已存在，请换个名字或直接覆盖`,
        });
      } else {
        applyImported(res.path, res.file_name);
      }
    } catch (err) {
      setConflict({ ...conflict, error: errText(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!form) return;
    setNotice(null);
    let parsedSchema: Record<string, unknown> | null = null;
    if (form.schemaText.trim()) {
      try {
        const obj = JSON.parse(form.schemaText);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          throw new Error('Schema 必须是 JSON 对象');
        }
        parsedSchema = obj as Record<string, unknown>;
      } catch (err) {
        setNotice({ type: 'err', text: `参数 Schema 无效：${errText(err)}` });
        return;
      }
    }
    const argsTemplate = form.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const timeout = Math.max(1, Math.min(300, Number(form.timeoutSecs) || 60));

    setBusy(true);
    try {
      const next = await saveCustomTool({
        id: form.id.trim(),
        label: form.label.trim(),
        description: form.description.trim(),
        binary_path: form.binary_path.trim(),
        args_template: argsTemplate,
        parameters_schema: parsedSchema,
        risk: form.risk,
        timeout_secs: timeout,
        cwd: form.cwd.trim(),
      });
      setTools(next);
      setForm(null);
      await onChanged();
      setNotice({ type: 'ok', text: `已保存自定义工具「${form.label.trim()}」，可在下方工具列表开启` });
    } catch (err) {
      setNotice({ type: 'err', text: errText(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (target: CustomToolConfig) => {
    setBusy(true);
    setNotice(null);
    try {
      const next = await deleteCustomTool(target.id, true);
      setTools(next);
      await onChanged();
      setNotice({ type: 'ok', text: `已删除自定义工具「${target.label}」` });
    } catch (err) {
      setNotice({ type: 'err', text: errText(err) });
    } finally {
      setBusy(false);
      setDeleteTarget(null);
    }
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-semibold text-foreground">自定义可执行工具（CLI）</div>
          <div className="text-[11px] text-muted-foreground">
            导入本地可执行程序到托管目录 <code className="font-mono">tools/</code>，配置描述与参数模板即可给模型调用。
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void handlePickBinary()}
          className="shrink-0 border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
        >
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
          导入可执行程序
        </Button>
      </div>

      {notice && (
        <div className={notice.type === 'ok' ? 'text-[11px] text-emerald-600 dark:text-emerald-400' : 'text-[11px] text-destructive'}>
          {notice.text}
        </div>
      )}

      {form && (
        <div className="space-y-2.5 rounded-lg border border-border bg-background p-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="ct-id" required>工具标识</Label>
              <Input
                id="ct-id"
                value={form.id}
                onChange={(e) => setForm({ ...form, id: e.target.value })}
                placeholder="pdf2md"
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ct-label" required>显示名称</Label>
              <Input
                id="ct-label"
                value={form.label}
                onChange={(e) => setForm({ ...form, label: e.target.value })}
                placeholder="PDF 转 Markdown"
                className="h-8 text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="ct-desc" required>工具描述（告诉模型何时调用）</Label>
            <Input
              id="ct-desc"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="将本地 PDF 文件转换为 Markdown 文本"
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="ct-bin" required>可执行程序路径</Label>
            <div className="flex items-center gap-2">
              <Input
                id="ct-bin"
                value={form.binary_path}
                onChange={(e) => setForm({ ...form, binary_path: e.target.value })}
                className="h-8 font-mono text-xs"
              />
              <Button type="button" size="sm" variant="outline" onClick={() => void handlePickBinary()} className="h-8 shrink-0">
                重选
              </Button>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="ct-args">参数模板（每行一个参数，支持 {'{{param}}'} 占位符）</Label>
            <Textarea
              id="ct-args"
              rows={3}
              value={form.argsText}
              onChange={(e) => setForm({ ...form, argsText: e.target.value })}
              placeholder={'--input\n{{input_path}}\n--output\n{{output_path}}'}
              className="font-mono text-xs"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label>风险等级</Label>
              <Select value={form.risk} onValueChange={(v) => setForm({ ...form, risk: v as DesktopRisk })}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read">只读（read）</SelectItem>
                  <SelectItem value="write">写入（write）</SelectItem>
                  <SelectItem value="execute">命令（execute）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="ct-timeout">超时时间（秒，1–300）</Label>
              <Input
                id="ct-timeout"
                value={form.timeoutSecs}
                onChange={(e) => setForm({ ...form, timeoutSecs: e.target.value })}
                className="h-8 font-mono text-xs"
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => setForm(null)} disabled={busy}>
              取消
            </Button>
            <Button type="button" size="sm" variant="primary" onClick={() => void handleSave()} disabled={busy}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              保存工具
            </Button>
          </div>
        </div>
      )}

      {tools.length > 0 && (
        <div className="divide-y divide-border/70 rounded-lg border border-border bg-background">
          {tools.map((tool) => (
            <div key={tool.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{tool.label}</span>
                  <span className="rounded bg-muted px-1 py-0 font-mono text-[10px] text-muted-foreground">
                    custom__{tool.id}
                  </span>
                </div>
                <div className="truncate text-[11px] text-muted-foreground">{tool.description}</div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0"
                  aria-label={`编辑 ${tool.label}`}
                  onClick={() => setForm({
                    id: tool.id,
                    label: tool.label,
                    description: tool.description,
                    binary_path: tool.binary_path,
                    argsText: tool.args_template.join('\n'),
                    schemaText: tool.parameters_schema ? JSON.stringify(tool.parameters_schema, null, 2) : '',
                    risk: tool.risk,
                    timeoutSecs: String(tool.timeout_secs || 60),
                    cwd: tool.cwd || '',
                  })}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                  aria-label={`删除 ${tool.label}`}
                  onClick={() => setDeleteTarget(tool)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除自定义工具"
        description={
          deleteTarget
            ? `确定删除自定义工具「${deleteTarget.label}」（custom__${deleteTarget.id}）吗？若程序位于 tools/ 托管目录，将一并移除托管副本。`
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

      {conflict && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-background p-5 shadow-xl">
            <div>
              <h4 className="text-sm font-semibold text-foreground">发现同名托管程序</h4>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                托管目录 <code className="font-mono">tools/</code> 中已存在{' '}
                <code className="font-mono text-foreground">{conflict.fileName}</code>。
                请选择覆盖已有文件，或重命名后导入。
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ct-rename">重命名文件名</Label>
              <Input
                id="ct-rename"
                value={conflict.renameValue}
                onChange={(e) => setConflict({ ...conflict, renameValue: e.target.value, error: '' })}
                className="font-mono text-xs"
              />
              {conflict.error && <p className="text-[11px] text-destructive">{conflict.error}</p>}
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConflict(null)}>
                取消
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void handleResolveConflict('overwrite')}>
                覆盖已有文件
              </Button>
              <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => void handleResolveConflict('rename')}>
                重命名导入
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default CustomToolsSection;
