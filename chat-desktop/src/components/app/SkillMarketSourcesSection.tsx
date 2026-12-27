import { useState } from 'react';
import { Globe, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import type { SkillMarketSource, UserPreferences } from '@/lib/preferences';

export interface SkillMarketSourcesSectionProps {
  prefs: UserPreferences;
  onChangePrefs: (next: UserPreferences) => void;
}

function validateMarketUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请输入技能市场 JSON 地址' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'URL 格式无效，请填写完整地址' };
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1');
  if (!isHttps && !isLocalHttp) {
    return { ok: false, error: '仅支持 https:// 地址（本地调试可用 http://localhost / 127.0.0.1）' };
  }
  return { ok: true, url: parsed.toString() };
}

export function SkillMarketSourcesSection({ prefs, onChangePrefs }: SkillMarketSourcesSectionProps) {
  const [urlInput, setUrlInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [error, setError] = useState('');

  const markets = prefs.skillMarkets || [];

  const handleAdd = () => {
    const check = validateMarketUrl(urlInput);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    if (markets.some((m) => m.url === check.url)) {
      setError('该技能市场地址已存在');
      return;
    }
    const nextItem: SkillMarketSource = {
      id: `mkt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      url: check.url,
      name: nameInput.trim() || undefined,
      enabled: true,
    };
    onChangePrefs({
      ...prefs,
      skillMarkets: [...markets, nextItem],
    });
    setUrlInput('');
    setNameInput('');
    setError('');
  };

  const handleToggle = (id: string, enabled: boolean) => {
    onChangePrefs({
      ...prefs,
      skillMarkets: markets.map((m) => (m.id === id ? { ...m, enabled } : m)),
    });
  };

  const handleDelete = (id: string) => {
    onChangePrefs({
      ...prefs,
      skillMarkets: markets.filter((m) => m.id !== id),
    });
  };

  return (
    <div className="space-y-3 border-t border-border/70 pt-4">
      <div className="space-y-0.5">
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Globe className="size-4 text-primary" />
          <span>技能市场地址</span>
        </div>
        <p className="text-xs text-muted-foreground">
          配置远端技能市场 JSON 订阅地址（协议见 <code className="rounded bg-muted px-1">shared/desktop-skill-market.md</code>），支持添加多个、启停与删除。
        </p>
      </div>

      <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3">
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
            placeholder="名称（可选，如：官方市场）"
            className="h-8 text-xs sm:w-40 sm:shrink-0"
          />
          <Input
            value={urlInput}
            onChange={(e) => {
              setUrlInput(e.target.value);
              if (error) setError('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAdd();
              }
            }}
            placeholder="https://cdn.example.com/skills/market.json"
            className="h-8 flex-1 font-mono text-xs"
          />
          <Button type="button" size="sm" onClick={handleAdd} className="h-8 shrink-0 gap-1 text-xs">
            <Plus className="size-3.5" />
            添加
          </Button>
        </div>
        {error && <p className="text-[11px] text-destructive">{error}</p>}
      </div>

      {markets.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          暂未配置技能市场地址
        </div>
      ) : (
        <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-background">
          {markets.map((m) => (
            <div key={m.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1 space-y-0.5">
                {m.name && (
                  <div className="truncate text-xs font-medium text-foreground">{m.name}</div>
                )}
                <div className="truncate font-mono text-[11px] text-muted-foreground" title={m.url}>
                  {m.url}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Switch
                  checked={m.enabled}
                  onCheckedChange={(checked) => handleToggle(m.id, checked)}
                  aria-label={`启用技能市场 ${m.name || m.url}`}
                />
                <button
                  type="button"
                  onClick={() => handleDelete(m.id)}
                  aria-label={`删除技能市场 ${m.name || m.url}`}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
