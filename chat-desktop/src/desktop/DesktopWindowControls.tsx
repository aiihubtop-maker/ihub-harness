import { useCallback, useEffect, useState } from 'react';
import { Copy, Minus, Square, X } from 'lucide-react';
import {
  hideWindow,
  isDesktopHost,
  isWindowMaximized,
  minimizeWindow,
  toggleMaximizeWindow,
} from '@/desktop/host';
import { Tip } from '@/components/ui/tooltip';

/** macOS 保留系统原生标题栏（交通灯按钮），不重复自绘。 */
export const isMacHost = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);

/**
 * 窗口控制按钮（最小化 / 最大化 / 关闭到托盘）。
 *
 * 不再单独占一行标题栏：按钮浮在应用顶部右侧（样式见 desktop.scss 的 .ihub-window-controls），
 * 应用主区头部与侧栏顶栏各自是拖拽区（data-tauri-drag-region="deep"），
 * 双击切换最大化由 Tauri 的拖拽脚本负责。
 * 仅在 Tauri 宿主内渲染；浏览器调试时返回 null，界面与 Web 端一致。
 */
export default function DesktopWindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isDesktopHost()) return undefined;
    const sync = () => { void isWindowMaximized().then(setMaximized); };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  const handleToggleMaximize = useCallback(() => {
    void toggleMaximizeWindow().then(setMaximized);
  }, []);

  if (!isDesktopHost() || isMacHost) return null;

  return (
    <div className="ihub-window-controls">
      <Tip label="最小化">
        <button
          type="button"
          className="ihub-window-controls__btn"
          onClick={minimizeWindow}
          aria-label="最小化"
        >
          <Minus />
        </button>
      </Tip>
      <Tip label={maximized ? '还原' : '最大化'}>
        <button
          type="button"
          className="ihub-window-controls__btn"
          onClick={handleToggleMaximize}
          aria-label={maximized ? '还原' : '最大化'}
        >
          {maximized ? <Copy /> : <Square />}
        </button>
      </Tip>
      <Tip label="关闭到托盘（从托盘菜单退出）">
        <button
          type="button"
          className="ihub-window-controls__btn is-close"
          onClick={hideWindow}
          aria-label="关闭到托盘"
        >
          <X />
        </button>
      </Tip>
    </div>
  );
}
