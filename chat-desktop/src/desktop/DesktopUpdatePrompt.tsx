import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { updater, useUpdater } from '@/desktop/updater';

/**
 * 应用内更新提示：后台静默检查命中、或用户主动开始安装后弹出。
 *
 * 下载中不允许关闭，避免「以为没在更新」；安装完成但重启失败时保留提示，
 * 让用户手动重启而不是误以为新版本已经生效。
 */
export function DesktopUpdatePrompt() {
  const state = useUpdater();
  const { status, update, progress, error, dialogOpen, version } = state;

  useEffect(() => {
    if (dialogOpen) void updater.ensureVersion();
  }, [dialogOpen]);

  const visible = dialogOpen
    && (status === 'available' || status === 'downloading' || status === 'installed' || status === 'error');
  if (!visible) return null;

  const downloading = status === 'downloading';
  const title = status === 'available'
    ? `发现新版本 v${update?.version ?? ''}`
    : downloading
      ? `正在下载 v${update?.version ?? ''}`
      : status === 'installed'
        ? '更新已安装，请手动重启'
        : '更新失败';

  const description = status === 'available'
    ? [
      update?.notes ? update.notes.trim().slice(0, 240) : '',
      `当前版本 v${version ?? '未知'}，下载完成后应用会自动重启。`,
    ].filter(Boolean).join('\n\n')
    : downloading
      ? '下载与安装过程中请不要关闭应用，完成后会自动重启。'
      : status === 'installed'
        ? '安装已完成，但自动重启没有成功，请手动退出并重新打开应用。'
        : (error ?? '请稍后重试');

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ihub-update-title"
        aria-describedby="ihub-update-desc"
        className="w-full max-w-sm rounded-xl border border-border bg-background p-5 text-foreground shadow-lg"
      >
        <h3 id="ihub-update-title" className="text-sm font-semibold">
          {title}
        </h3>
        <p id="ihub-update-desc" className="mt-1.5 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>

        {downloading && (
          <div className="mt-4 space-y-1.5">
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted ring-1 ring-border/50">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${progress ?? 0}%` }}
              />
            </div>
            <div className="text-right text-[11px] tabular-nums text-muted-foreground">
              {progress === null ? '准备中…' : `${progress}%`}
            </div>
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          {status === 'available' && (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => updater.dismiss()}>
                稍后
              </Button>
              <Button type="button" variant="primary" size="sm" onClick={() => void updater.install()} autoFocus>
                立即更新
              </Button>
            </>
          )}
          {status === 'error' && (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => updater.dismiss()}>
                关闭
              </Button>
              <Button type="button" variant="primary" size="sm" onClick={() => void updater.install()}>
                重试
              </Button>
            </>
          )}
          {status === 'installed' && (
            <Button type="button" variant="outline" size="sm" onClick={() => updater.dismiss()}>
              知道了
            </Button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default DesktopUpdatePrompt;
