import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, ArrowRight, Globe, RotateCw, X } from 'lucide-react';
import { isDesktopHost } from '@/desktop/host';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export interface BrowserPanelProps {
  /** 当前浏览器地址（与大模型 `browser_open` / 页面跳转实时同步）。 */
  url: string;
  /** 是否暂时隐藏原生子 WebView（例如设置弹窗打开时避免原生视图遮挡 HTML 弹窗）。 */
  obscured?: boolean;
  onUrlChange: (url: string) => void;
  onClose: () => void;
}

function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/**
 * 右侧分栏内嵌浏览器面板。
 * 顶部是轻量的 HTML 工具栏（后退/前进/刷新/地址栏/关闭），下方区域由 Rust 的 Tauri 子 WebView 实时贴合渲染。
 */
export function BrowserPanel({ url, obscured = false, onUrlChange, onClose }: BrowserPanelProps) {
  const [address, setAddress] = useState(url);
  const [error, setError] = useState('');
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setAddress(url);
  }, [url]);

  const syncBounds = useCallback(() => {
    if (!isDesktopHost() || !slotRef.current) return;
    const rect = slotRef.current.getBoundingClientRect();
    void invoke('browser_set_bounds', {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      visible: !obscured && rect.width >= 20 && rect.height >= 20,
    }).catch(() => { /* ignore */ });
  }, [obscured]);

  useEffect(() => {
    if (!isDesktopHost()) return undefined;
    let rafId = 0;
    const schedule = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(syncBounds);
    };
    schedule();
    const ro = new ResizeObserver(schedule);
    if (slotRef.current) ro.observe(slotRef.current);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [syncBounds]);

  const handleNavigate = async () => {
    const target = normalizeUrlInput(address);
    if (!target) return;
    setError('');
    try {
      const rect = slotRef.current?.getBoundingClientRect();
      const bounds = rect && rect.width >= 20 && rect.height >= 20
        ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
        : undefined;
      const finalUrl = await invoke<string>('browser_nav_open', { url: target, bounds });
      setAddress(finalUrl);
      onUrlChange(finalUrl);
      requestAnimationFrame(syncBounds);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClose = async () => {
    if (isDesktopHost()) {
      await invoke('browser_panel_close').catch(() => { /* ignore */ });
    }
    onClose();
  };

  return (
    <section className="col-start-3 row-start-1 flex min-w-[380px] w-[48%] max-w-[65%] shrink-0 flex-col border-l border-border bg-background">
      {/* 浏览器工具栏 */}
      <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border px-2.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="后退"
          aria-label="后退"
          onClick={() => void invoke('browser_go_back').catch(() => { /* ignore */ })}
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="前进"
          aria-label="前进"
          onClick={() => void invoke('browser_go_forward').catch(() => { /* ignore */ })}
        >
          <ArrowRight className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="刷新"
          aria-label="刷新"
          onClick={() => void invoke('browser_reload').catch(() => { /* ignore */ })}
        >
          <RotateCw className="size-3.5" />
        </Button>
        <form
          className="flex min-w-0 flex-1 items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            void handleNavigate();
          }}
        >
          <Input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="输入公网 https:// 网址后回车"
            className="h-7 flex-1 rounded-full bg-muted/50 px-3 text-xs"
          />
        </form>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="关闭浏览器分栏"
          aria-label="关闭浏览器分栏"
          onClick={() => void handleClose()}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {error && (
        <div className="border-b border-border bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          {error}
        </div>
      )}
      {/* 原生子 WebView 占位容器 */}
      <div
        ref={slotRef}
        className="flex min-h-0 flex-1 items-center justify-center bg-muted/20 text-xs text-muted-foreground"
      >
        {!url ? (
          <div className="flex flex-col items-center gap-2 px-6 text-center">
            <Globe className="size-6 opacity-50" />
            <p>在上方输入网址，或让助手调用内置浏览器打开网页</p>
          </div>
        ) : obscured ? (
          <p>弹窗打开期间已暂时隐藏网页视图</p>
        ) : null}
      </div>
    </section>
  );
}

export default BrowserPanel;
