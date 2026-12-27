import { useEffect } from 'react';
import { Download, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { updater, useUpdater } from '@/desktop/updater';
import { isDesktopHost } from '@/desktop/host';

/** 设置页「关于与更新」：版本号、手动检查与下载入口（更新检查全部在本机完成）。 */
export function DesktopUpdateSettings() {
  const state = useUpdater();
  const { status, version, update, progress, error } = state;

  useEffect(() => {
    void updater.ensureVersion();
  }, []);

  const busy = status === 'checking' || status === 'downloading';

  const statusText = (() => {
    switch (status) {
      case 'checking':
        return '正在检查更新…';
      case 'up-to-date':
        return '已是最新版本';
      case 'available':
        return `发现新版本 v${update?.version ?? ''}`;
      case 'downloading':
        return progress === null ? '正在下载更新…' : `正在下载更新 ${progress}%`;
      case 'installed':
        return '更新已安装，重启应用后生效';
      case 'error':
        return error ?? '检查更新失败';
      case 'unsupported':
        return isDesktopHost() ? '当前环境不支持自动更新' : '浏览器调试模式下不检查更新';
      default:
        return '尚未检查更新';
    }
  })();

  const statusTone = status === 'error'
    ? 'text-destructive'
    : status === 'available'
      ? 'text-primary'
      : 'text-muted-foreground';

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-border bg-muted/25 p-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-xs text-muted-foreground">当前版本</div>
            <div className="mt-1 font-mono text-lg font-semibold text-foreground">
              v{version ?? '—'}
            </div>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || status === 'unsupported'}
              onClick={() => void updater.check('manual')}
            >
              {status === 'checking' ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              检查更新
            </Button>
            {status === 'available' && (
              <Button type="button" variant="primary" size="sm" onClick={() => void updater.install()}>
                <Download />
                下载并安装
              </Button>
            )}
          </div>
        </div>
        <p className={`mt-3 text-xs ${statusTone}`}>{statusText}</p>
      </div>

      <div className="space-y-1.5 text-[11px] leading-relaxed text-muted-foreground">
        <p>更新包由官方签名校验，安装完成后应用会自动重启到新版本。</p>
        <p>应用启动后会静默检查一次；更新源不可用时不会影响正常使用。</p>
      </div>
    </div>
  );
}

export default DesktopUpdateSettings;
