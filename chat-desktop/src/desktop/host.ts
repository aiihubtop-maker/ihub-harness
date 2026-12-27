/**
 * Tauri 宿主桥接：窗口控制、系统通知与宿主事件。
 *
 * 全部走动态 import：浏览器里跑 `npm run dev`（非 Tauri 宿主）时，
 * 这些模块不会被加载，调用方拿到的都是无操作结果，界面照常可用。
 */

/** 是否运行在 Tauri 宿主内（Tauri 2 会向窗口注入 __TAURI_INTERNALS__）。 */
export function isDesktopHost(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 宿主事件名：与 src-tauri/src/lib.rs 中 emit 的名称保持一致。 */
export const HOST_EVENT_NEW_CHAT = 'desktop://new-chat';

async function currentWindow() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

/** 窗口操作失败不能影响界面：宿主不可用时静默忽略。 */
async function runWindowAction(action: (win: Awaited<ReturnType<typeof currentWindow>>) => Promise<unknown>): Promise<void> {
  if (!isDesktopHost()) return;
  try {
    await action(await currentWindow());
  } catch {
    // 权限缺失或窗口已销毁
  }
}

export function minimizeWindow(): void {
  void runWindowAction((win) => win.minimize());
}

/** 切换最大化，返回切换后的状态；宿主不可用时返回 false。 */
export async function toggleMaximizeWindow(): Promise<boolean> {
  if (!isDesktopHost()) return false;
  try {
    const win = await currentWindow();
    if (await win.isMaximized()) {
      await win.unmaximize();
      return false;
    }
    await win.maximize();
    return true;
  } catch {
    return false;
  }
}

export async function isWindowMaximized(): Promise<boolean> {
  if (!isDesktopHost()) return false;
  try {
    return await (await currentWindow()).isMaximized();
  } catch {
    return false;
  }
}

/**
 * 隐藏窗口（等同「关闭到托盘」）。
 *
 * 宿主侧拦截了 CloseRequested 并改为隐藏，窗口关闭按钮必须走 hide，
 * 否则会绕过托盘常驻逻辑。
 */
export function hideWindow(): void {
  void runWindowAction((win) => win.hide());
}

/** 申请系统通知权限；已授权或宿主不支持时返回是否可用。 */
export async function requestNotificationPermission(): Promise<boolean> {
  if (!isDesktopHost()) return false;
  try {
    const { isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
    if (await isPermissionGranted()) return true;
    return (await requestPermission()) === 'granted';
  } catch {
    return false;
  }
}

/**
 * 发送系统通知。
 *
 * 窗口处于前台时静默跳过：用户已经在看界面，再弹通知只是噪音。
 */
export async function notifyDesktop(title: string, body: string): Promise<void> {
  if (!isDesktopHost() || document.hasFocus()) return;
  try {
    const { isPermissionGranted, sendNotification } = await import('@tauri-apps/plugin-notification');
    if (!(await isPermissionGranted())) return;
    sendNotification({ title, body });
  } catch {
    // 通知不可用不影响对话主流程
  }
}

/** 订阅宿主事件（托盘菜单、全局快捷键），返回取消订阅函数。 */
export function onHostEvent(name: string, handler: () => void): () => void {
  if (!isDesktopHost()) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import('@tauri-apps/api/event')
    .then(({ listen }) => listen(name, () => handler()))
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    })
    .catch(() => {
      // 宿主事件不可用时忽略
    });
  return () => {
    cancelled = true;
    unlisten?.();
  };
}
