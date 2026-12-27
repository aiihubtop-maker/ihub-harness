import { useEffect } from 'react';
import App from '@/App';
import DesktopWindowControls, { isMacHost } from '@/desktop/DesktopWindowControls';
import DesktopUpdatePrompt from '@/desktop/DesktopUpdatePrompt';
import { isDesktopHost, requestNotificationPermission } from '@/desktop/host';
import { updater } from '@/desktop/updater';
import { cn } from '@/lib/utils';

/** 保留原生右键菜单的目标：输入框与代码块（复制/粘贴/全选仍然要用）。 */
const NATIVE_CONTEXT_SELECTOR = 'input, textarea, [contenteditable="true"], pre, code';

/**
 * 桌面端根组件：窗口控制 + 聊天应用。
 *
 * 不再有独立标题栏：窗口控制浮在应用顶部右侧，应用主区头部与侧栏顶栏本身就是拖拽区。
 * 浏览器调试（npm run dev）时窗口控制不渲染，其余与 Web 端一致。
 */
export default function DesktopRoot() {
  // Windows/Linux 需要自绘窗口控制；macOS 走系统原生标题栏
  const showWindowControls = isDesktopHost() && !isMacHost;

  useEffect(() => {
    if (!isDesktopHost()) return undefined;
    void requestNotificationPermission();

    // 启动静默检查更新：延迟到首屏与登录恢复之后再查，失败不打断任何流程
    const updateTimer = window.setTimeout(() => {
      void updater.check('silent');
    }, 5000);

    // WebView 默认右键菜单（刷新/检查元素）不是桌面应用该有的行为
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(NATIVE_CONTEXT_SELECTOR)) return;
      e.preventDefault();
    };
    window.addEventListener('contextmenu', onContextMenu);
    return () => {
      window.clearTimeout(updateTimer);
      window.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  return (
    <div className={cn('ihub-desktop', showWindowControls && 'ihub-desktop--window-controls')}>
      <DesktopWindowControls />
      <DesktopUpdatePrompt />
      <div className="ihub-desktop__body">
        <App />
      </div>
    </div>
  );
}
