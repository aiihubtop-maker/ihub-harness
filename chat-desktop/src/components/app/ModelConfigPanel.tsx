import { useEffect, useState } from 'react';
import {
  ArrowLeft, Brain, Cpu, Eye, EyeOff, Loader2, Pencil, Plus, Trash2,
} from 'lucide-react';
import {
  createCustomModel,
  deleteCustomModel,
  listCustomModels,
  updateCustomModel,
  type CustomModelItem,
  type ModelProvider,
  type SaveCustomModelPayload,
  type ThinkingLevelOption,
} from '@/lib/api/auth';
import {
  createLocalModel,
  deleteLocalModel,
  listLocalModels,
  updateLocalModel,
} from '@/lib/localModels';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

const DEFAULT_THINKING_LEVELS: ThinkingLevelOption[] = [
  { key: 'low', name: '低' },
  { key: 'medium', name: '中' },
  { key: 'high', name: '高' },
];

interface ModelFormState {
  id: string;
  provider: ModelProvider;
  apiKey: string;
  apiKeyMask: string;
  baseUrl: string;
  modelId: string;
  modelName: string;
  maxInputTokens: string;
  maxOutputTokens: string;
  thinking: boolean;
  thinkingLevels: ThinkingLevelOption[];
  temperature: string;
  topP: string;
  topK: string;
}

const EMPTY_FORM: ModelFormState = {
  id: '',
  provider: 'openai',
  apiKey: '',
  apiKeyMask: '',
  baseUrl: '',
  modelId: '',
  modelName: '',
  maxInputTokens: '',
  maxOutputTokens: '',
  thinking: false,
  thinkingLevels: [],
  temperature: '',
  topP: '',
  topK: '',
};

const PROVIDER_META: Record<ModelProvider, { label: string; urlPlaceholder: string; desc: string }> = {
  openai: {
    label: 'OpenAI',
    urlPlaceholder: 'https://api.openai.com/v1',
    desc: '兼容 /chat/completions 接口',
  },
  anthropic: {
    label: 'Anthropic',
    urlPlaceholder: 'https://api.anthropic.com/v1',
    desc: '兼容 /messages 接口',
  },
};

function fmtTokens(n: number | null): string {
  if (n === null || n <= 0) return '-';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}K`;
  return String(n);
}

function parseOptionalInt(raw: string, label: string, min: number): { value: number | null; error?: string } {
  const s = raw.trim();
  if (!s) return { value: null };
  const n = Number(s);
  if (!Number.isInteger(n) || n < min) {
    return { value: null, error: `${label} 必须是 >= ${min} 的整数` };
  }
  return { value: n };
}

function parseOptionalFloat(raw: string, label: string, min: number, max: number): { value: number | null; error?: string } {
  const s = raw.trim();
  if (!s) return { value: null };
  const n = Number(s);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { value: null, error: `${label} 必须在 ${min} ~ ${max} 之间` };
  }
  return { value: n };
}

function toFormState(model: CustomModelItem): ModelFormState {
  return {
    id: model.id,
    provider: model.provider === 'anthropic' ? 'anthropic' : 'openai',
    apiKey: '',
    apiKeyMask: model.api_key_mask || '',
    baseUrl: model.base_url,
    modelId: model.model_id,
    modelName: model.model_name,
    maxInputTokens: model.max_input_tokens === null ? '' : String(model.max_input_tokens),
    maxOutputTokens: model.max_output_tokens === null ? '' : String(model.max_output_tokens),
    thinking: Boolean(model.thinking),
    thinkingLevels: Array.isArray(model.thinking_levels)
      ? model.thinking_levels.map((item) => ({ key: item.key, name: item.name }))
      : [],
    temperature: model.temperature === null ? '' : String(model.temperature),
    topP: model.top_p === null ? '' : String(model.top_p),
    topK: model.top_k === null ? '' : String(model.top_k),
  };
}

export interface ModelConfigPanelProps {
  onNotice: (notice: { type: 'ok' | 'err'; text: string } | null) => void;
  offline?: boolean;
}

export function ModelConfigPanel({ onNotice, offline = false }: ModelConfigPanelProps) {
  const [models, setModels] = useState<CustomModelItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState('');
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<ModelFormState>(EMPTY_FORM);
  const [showKey, setShowKey] = useState(false);

  const loadModels = async () => {
    if (offline) {
      setModels(listLocalModels());
      return;
    }
    setLoading(true);
    try {
      const list = await listCustomModels();
      setModels(list);
    } catch (err) {
      onNotice({ type: 'err', text: err instanceof Error ? err.message : '加载模型配置失败' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadModels();
  }, [offline]); // eslint-disable-line react-hooks/exhaustive-deps

  const openCreate = () => {
    setForm({ ...EMPTY_FORM });
    setShowKey(false);
    setEditing(true);
    onNotice(null);
  };

  const openEdit = (model: CustomModelItem) => {
    setForm(toFormState(model));
    setShowKey(false);
    setEditing(true);
    onNotice(null);
  };

  const cancelEdit = () => {
    setEditing(false);
    onNotice(null);
  };

  const handleDelete = async (model: CustomModelItem) => {
    setDeletingId(model.id);
    onNotice(null);
    try {
      if (offline) {
        deleteLocalModel(model.id);
      } else {
        await deleteCustomModel(model.id);
      }
      setModels((prev) => prev.filter((m) => m.id !== model.id));
      onNotice({ type: 'ok', text: `已删除模型「${model.model_name || model.model_id}」` });
    } catch (err) {
      onNotice({ type: 'err', text: err instanceof Error ? err.message : '删除失败' });
    } finally {
      setDeletingId('');
    }
  };

  const handleSave = async () => {
    const isEdit = Boolean(form.id);
    const modelId = form.modelId.trim();
    const modelName = form.modelName.trim() || modelId;
    const baseUrl = form.baseUrl.trim();
    const apiKey = form.apiKey.trim();

    if (!modelId) {
      onNotice({ type: 'err', text: '请填写 Model ID' });
      return;
    }
    if (!baseUrl || !/^https?:\/\/\S+/i.test(baseUrl)) {
      onNotice({ type: 'err', text: '请填写有效的调用地址（以 http:// 或 https:// 开头）' });
      return;
    }
    if (!isEdit && !apiKey) {
      onNotice({ type: 'err', text: '请填写 API 密钥' });
      return;
    }

    const maxIn = parseOptionalInt(form.maxInputTokens, '输入大小', 1);
    if (maxIn.error) { onNotice({ type: 'err', text: maxIn.error }); return; }

    const maxOut = parseOptionalInt(form.maxOutputTokens, '输出大小', 1);
    if (maxOut.error) { onNotice({ type: 'err', text: maxOut.error }); return; }

    const temperature = parseOptionalFloat(form.temperature, 'Temperature', 0, 2);
    if (temperature.error) { onNotice({ type: 'err', text: temperature.error }); return; }

    const topP = parseOptionalFloat(form.topP, 'Top P', 0, 1);
    if (topP.error) { onNotice({ type: 'err', text: topP.error }); return; }

    const topK = parseOptionalInt(form.topK, 'Top K', 1);
    if (topK.error) { onNotice({ type: 'err', text: topK.error }); return; }

    const cleanedLevels: ThinkingLevelOption[] = [];
    if (form.thinking) {
      const seen = new Set<string>();
      for (const item of form.thinkingLevels) {
        const key = item.key.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        cleanedLevels.push({ key, name: item.name.trim() || key });
      }
      if (cleanedLevels.length > 16) {
        onNotice({ type: 'err', text: '思考等级选项最多 16 个' });
        return;
      }
    }

    const payload: SaveCustomModelPayload = {
      provider: form.provider,
      model_id: modelId,
      model_name: modelName,
      base_url: baseUrl,
      api_key: apiKey,
      max_input_tokens: maxIn.value,
      max_output_tokens: maxOut.value,
      thinking: form.thinking,
      thinking_levels: cleanedLevels,
      temperature: temperature.value,
      top_p: topP.value,
      top_k: topK.value,
    };

    setSaving(true);
    onNotice(null);
    try {
      const saved = offline
        ? (isEdit ? updateLocalModel(form.id, payload) : createLocalModel(payload))
        : (isEdit
          ? await updateCustomModel(form.id, payload)
          : await createCustomModel(payload));
      setModels((prev) => (isEdit
        ? prev.map((m) => (m.id === saved.id ? saved : m))
        : [saved, ...prev]));
      setEditing(false);
      const suffix = offline ? '（仅保存在本机）' : '';
      onNotice({ type: 'ok', text: isEdit ? `已更新模型「${modelName}」${suffix}` : `已添加模型「${modelName}」${suffix}` });
    } catch (err) {
      onNotice({ type: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    const isEdit = Boolean(form.id);
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={cancelEdit}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            返回模型列表
          </button>
          <span className="text-xs font-semibold text-foreground">
            {isEdit ? '编辑自定义模型' : '添加自定义模型'}
          </span>
        </div>

        {/* 调用方式 */}
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-foreground">调用方式</label>
          <div className="grid grid-cols-2 gap-2.5">
            {(['openai', 'anthropic'] as const).map((provider) => {
              const active = form.provider === provider;
              const meta = PROVIDER_META[provider];
              return (
                <button
                  key={provider}
                  type="button"
                  onClick={() => setForm((prev) => ({ ...prev, provider }))}
                  className={cn(
                    'rounded-xl border p-2.5 text-left transition-all',
                    active
                      ? 'border-primary bg-primary/10'
                      : 'border-border bg-background hover:border-foreground/30',
                  )}
                >
                  <div className={cn('text-xs font-semibold', active ? 'text-primary' : 'text-foreground')}>
                    {meta.label}
                  </div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">{meta.desc}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 名称与 ID */}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">
              Model ID <span className="text-destructive">*</span>
            </label>
            <Input
              value={form.modelId}
              onChange={(e) => setForm((prev) => ({ ...prev, modelId: e.target.value }))}
              placeholder={form.provider === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4o'}
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">Model Name</label>
            <Input
              value={form.modelName}
              onChange={(e) => setForm((prev) => ({ ...prev, modelName: e.target.value }))}
              placeholder="留空默认使用 Model ID"
            />
          </div>
        </div>

        {/* 调用地址 */}
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-foreground">
            调用地址 (Base URL) <span className="text-destructive">*</span>
          </label>
          <Input
            value={form.baseUrl}
            onChange={(e) => setForm((prev) => ({ ...prev, baseUrl: e.target.value }))}
            placeholder={PROVIDER_META[form.provider].urlPlaceholder}
          />
        </div>

        {/* 密钥 */}
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-foreground">
            API 密钥 {!isEdit && <span className="text-destructive">*</span>}
          </label>
          <div className="relative">
            <Input
              type={showKey ? 'text' : 'password'}
              value={form.apiKey}
              onChange={(e) => setForm((prev) => ({ ...prev, apiKey: e.target.value }))}
              placeholder={isEdit ? `留空保持原密钥（${form.apiKeyMask || '已加密存储'}）` : 'sk-...'}
              className="pr-9 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => setShowKey((v) => !v)}
              aria-label={showKey ? '隐藏密钥' : '显示密钥'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            </button>
          </div>
        </div>

        {/* 输入输出大小 */}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">输入大小 (Tokens)</label>
            <Input
              type="number"
              min={1}
              step={1}
              value={form.maxInputTokens}
              onChange={(e) => setForm((prev) => ({ ...prev, maxInputTokens: e.target.value }))}
              placeholder="例如 128000"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">输出大小 (Tokens)</label>
            <Input
              type="number"
              min={1}
              step={1}
              value={form.maxOutputTokens}
              onChange={(e) => setForm((prev) => ({ ...prev, maxOutputTokens: e.target.value }))}
              placeholder="例如 8192"
            />
          </div>
        </div>

        {/* 是否支持思考与自定义思考等级 */}
        <div className="space-y-2.5 rounded-xl border border-border bg-muted/25 px-3.5 py-2.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Brain className="size-3.5 text-primary" />
                是否支持思考
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                开启后可自定义思考等级选项（key 传给上游，名称用于下拉展示）
              </div>
            </div>
            <button
              type="button"
              onClick={() => setForm((prev) => {
                const nextThinking = !prev.thinking;
                return {
                  ...prev,
                  thinking: nextThinking,
                  thinkingLevels: nextThinking && prev.thinkingLevels.length === 0
                    ? DEFAULT_THINKING_LEVELS.map((item) => ({ ...item }))
                    : prev.thinkingLevels,
                };
              })}
              className={cn(
                'rounded-full border px-3 py-1 text-[11px] font-medium transition-colors',
                form.thinking
                  ? 'border-primary bg-primary/15 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground',
              )}
            >
              {form.thinking ? '支持' : '不支持'}
            </button>
          </div>

          {form.thinking && (
            <div className="space-y-2 border-t border-border/70 pt-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-foreground">思考等级选项</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setForm((prev) => ({
                      ...prev,
                      thinkingLevels: DEFAULT_THINKING_LEVELS.map((item) => ({ ...item })),
                    }))}
                    className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    填入默认（低/中/高）
                  </button>
                  <button
                    type="button"
                    onClick={() => setForm((prev) => ({
                      ...prev,
                      thinkingLevels: [...prev.thinkingLevels, { key: '', name: '' }],
                    }))}
                    className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15"
                  >
                    <Plus className="size-3" />
                    添加选项
                  </button>
                </div>
              </div>

              {form.thinkingLevels.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border bg-background/60 px-3 py-2 text-[11px] text-muted-foreground">
                  暂未配置自定义等级，聊天时将默认提供「低 / 中 / 高」。
                </div>
              ) : (
                <div className="space-y-1.5">
                  {form.thinkingLevels.map((item, idx) => (
                    <div key={idx} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
                      <Input
                        value={item.key}
                        onChange={(e) => setForm((prev) => ({
                          ...prev,
                          thinkingLevels: prev.thinkingLevels.map((lv, i) => (
                            i === idx ? { ...lv, key: e.target.value } : lv
                          )),
                        }))}
                        placeholder="key，例如 low"
                        className="h-8 font-mono text-xs"
                      />
                      <Input
                        value={item.name}
                        onChange={(e) => setForm((prev) => ({
                          ...prev,
                          thinkingLevels: prev.thinkingLevels.map((lv, i) => (
                            i === idx ? { ...lv, name: e.target.value } : lv
                          )),
                        }))}
                        placeholder="显示名称，例如 很低端"
                        className="h-8 text-xs"
                      />
                      <button
                        type="button"
                        aria-label="删除思考等级"
                        onClick={() => setForm((prev) => ({
                          ...prev,
                          thinkingLevels: prev.thinkingLevels.filter((_, i) => i !== idx),
                        }))}
                        className="inline-flex size-8 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 采样参数 */}
        <div className="grid grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">Temperature</label>
            <Input
              type="number"
              min={0}
              max={2}
              step={0.1}
              value={form.temperature}
              onChange={(e) => setForm((prev) => ({ ...prev, temperature: e.target.value }))}
              placeholder="0 ~ 2"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">Top P</label>
            <Input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={form.topP}
              onChange={(e) => setForm((prev) => ({ ...prev, topP: e.target.value }))}
              placeholder="0 ~ 1"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">Top K</label>
            <Input
              type="number"
              min={1}
              step={1}
              value={form.topK}
              onChange={(e) => setForm((prev) => ({ ...prev, topK: e.target.value }))}
              placeholder="正整数"
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button variant="outline" size="sm" onClick={cancelEdit} disabled={saving}>取消</Button>
          <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={saving}>
            {saving ? <Loader2 className="animate-spin" /> : null}
            {isEdit ? '保存修改' : '添加模型'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-xs font-semibold text-foreground">自定义模型</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            {offline
              ? '支持 OpenAI 与 Anthropic 协议；当前为离线模式，配置仅保存在本机，不会同步到后端。'
              : '支持 OpenAI 与 Anthropic 协议；密钥加密托管在服务端，界面仅展示脱敏掩码。'}
          </div>
        </div>
        <Button variant="primary" size="sm" onClick={openCreate} className="shrink-0">
          <Plus className="size-3.5" />
          添加模型
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center rounded-xl border border-border bg-muted/20 py-10 text-xs text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" />
          正在加载模型配置...
        </div>
      ) : models.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center">
          <Cpu className="size-7 text-muted-foreground/60" />
          <div className="mt-2.5 text-xs font-medium text-foreground">暂未配置自定义模型</div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {offline
              ? '点击右上角「添加模型」填写调用地址、密钥与参数即可保存至本机。'
              : '点击右上角「添加模型」填写调用地址、密钥与参数即可保存至账号。'}
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {models.map((m) => (
            <div
              key={m.id}
              className="rounded-xl border border-border bg-background p-3.5 transition-colors hover:border-foreground/20"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-foreground">
                      {m.model_name || m.model_id}
                    </span>
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[10px] font-medium uppercase',
                        m.provider === 'anthropic'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
                      )}
                    >
                      {PROVIDER_META[m.provider === 'anthropic' ? 'anthropic' : 'openai'].label}
                    </span>
                    {m.thinking && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                        <Brain className="size-2.5" />
                        思考模式
                      </span>
                    )}
                  </div>
                  <Tip label={m.model_id}>
                    <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                      {m.model_id}
                    </div>
                  </Tip>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => openEdit(m)}
                    aria-label="编辑模型"
                    className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={deletingId === m.id}
                    onClick={() => void handleDelete(m)}
                    aria-label="删除模型"
                    className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                  >
                    {deletingId === m.id ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                  </button>
                </div>
              </div>

              <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                <Tip label={m.base_url}>
                  <span className="max-w-[260px] truncate">
                    地址: <span className="font-mono text-foreground">{m.base_url}</span>
                  </span>
                </Tip>
                <span>
                  密钥: <span className="font-mono text-foreground">{m.api_key_mask || '-'}</span>
                </span>
                <span>
                  输入/输出: <span className="font-mono text-foreground">{fmtTokens(m.max_input_tokens)} / {fmtTokens(m.max_output_tokens)}</span>
                </span>
                {(m.temperature !== null || m.top_p !== null || m.top_k !== null) && (
                  <span>
                    参数:{' '}
                    <span className="font-mono text-foreground">
                      {[
                        m.temperature !== null ? `T=${m.temperature}` : '',
                        m.top_p !== null ? `P=${m.top_p}` : '',
                        m.top_k !== null ? `K=${m.top_k}` : '',
                      ].filter(Boolean).join(' ')}
                    </span>
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
