import type { ReactNode } from 'react';

/**
 * 未进入工作区（恢复会话 / 登录 / 工作区懒加载）时的桌面外壳。
 *
 * 窗口是无边框的（decorations: false），而这些界面没有应用头部可以当拖拽区，
 * 所以整页作为拖拽区；输入框、按钮等可交互元素由 Tauri 拖拽脚本自动排除。
 */
export default function DesktopGuestShell({ children }: { children: ReactNode }) {
  return (
    <div className="h-full" data-tauri-drag-region="deep">
      {children}
    </div>
  );
}
