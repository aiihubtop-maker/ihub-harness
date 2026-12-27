import { useSyncExternalStore } from 'react';
import { isDesktopHost } from '@/desktop/host';

/**
 * 桌面端应用更新状态机：检查 → 下载 → 安装 → 重启。
 *
 * 与 Tauri 插件解耦（`UpdaterApi` 可注入），浏览器里跑 `npm run dev` 时 api 为 null，
 * 状态恒为 unsupported，也不会加载任何插件模块。
 */

export interface AvailableUpdate {
  version: string;
  currentVersion: string;
  notes: string;
  /** 下载并安装；onProgress 收到 0-100，总长度未知时为 null。 */
  downloadAndInstall: (onProgress: (percent: number | null) => void) => Promise<void>;
}

export interface UpdaterApi {
  getVersion: () => Promise<string>;
  /** 没有新版本时返回 null。 */
  check: () => Promise<AvailableUpdate | null>;
  relaunch: () => Promise<void>;
}

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'installed'
  | 'error'
  | 'unsupported';

export interface UpdaterState {
  status: UpdaterStatus;
  /** 当前安装的版本号 */
  version: string | null;
  update: { version: string; notes: string } | null;
  /** 下载进度 0-100，未知时为 null */
  progress: number | null;
  error: string | null;
  /** 是否弹出应用内更新提示（后台静默检查命中、或用户主动开始安装） */
  dialogOpen: boolean;
}

const INITIAL_STATE: UpdaterState = {
  status: 'idle',
  version: null,
  update: null,
  progress: null,
  error: null,
  dialogOpen: false,
};

export interface UpdaterStore {
  getState: () => UpdaterState;
  subscribe: (listener: () => void) => () => void;
  /** 读取当前版本号（只用于展示，失败不提示）。 */
  ensureVersion: () => Promise<void>;
  check: (source: 'silent' | 'manual') => Promise<void>;
  install: () => Promise<void>;
  dismiss: () => void;
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return text.trim() || '更新失败，请稍后重试';
}

export function createUpdaterStore(api: UpdaterApi | null): UpdaterStore {
  let state: UpdaterState = api ? INITIAL_STATE : { ...INITIAL_STATE, status: 'unsupported' };
  // 待安装的更新对象含下载/安装闭包，不放进可序列化状态里
  let pending: AvailableUpdate | null = null;
  const listeners = new Set<() => void>();

  const set = (patch: Partial<UpdaterState>): void => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };

  const getState = (): UpdaterState => state;

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const ensureVersion = async (): Promise<void> => {
    if (!api || state.version) return;
    try {
      set({ version: await api.getVersion() });
    } catch {
      // 版本号只用于界面展示，读不到就保持为空
    }
  };

  const check = async (source: 'silent' | 'manual'): Promise<void> => {
    if (!api || state.status === 'checking' || state.status === 'downloading') return;
    set({ status: 'checking', error: null });
    try {
      const found = await api.check();
      if (!found) {
        pending = null;
        set({ status: 'up-to-date', update: null, progress: null, dialogOpen: false });
        return;
      }
      pending = found;
      set({
        status: 'available',
        update: { version: found.version, notes: found.notes },
        version: state.version ?? found.currentVersion,
        progress: null,
        // 后台静默检查命中才主动弹窗；手动检查在设置页内就地展示
        dialogOpen: source === 'silent',
      });
    } catch (err) {
      pending = null;
      if (source === 'silent') {
        // 静默检查失败必须完全安静：不能因为更新源不可用打断对话主流程
        set({ status: 'idle' });
        return;
      }
      set({ status: 'error', error: errorText(err) });
    }
  };

  const install = async (): Promise<void> => {
    if (!api || !pending || state.status === 'downloading') return;
    const target = pending;
    set({ status: 'downloading', progress: null, error: null, dialogOpen: true });
    try {
      await target.downloadAndInstall((percent) => set({ progress: percent }));
      pending = null;
      // 安装完成但重启失败时保留提示，让用户手动重启而不是以为已经生效
      set({ status: 'installed', update: null, progress: 100, dialogOpen: true });
      await api.relaunch();
    } catch (err) {
      set({ status: 'error', error: errorText(err) });
    }
  };

  const dismiss = (): void => {
    // 安装中不允许关闭，避免进度不可见且用户以为没在更新
    if (state.status === 'downloading') return;
    set({ dialogOpen: false });
  };

  return { getState, subscribe, ensureVersion, check, install, dismiss };
}

const tauriUpdaterApi: UpdaterApi = {
  async getVersion() {
    const { getVersion } = await import('@tauri-apps/api/app');
    return getVersion();
  },
  async check() {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) return null;
    return {
      version: update.version,
      currentVersion: update.currentVersion,
      notes: update.body ?? '',
      async downloadAndInstall(onProgress) {
        let total = 0;
        let received = 0;
        await update.downloadAndInstall((event) => {
          if (event.event === 'Started') {
            total = event.data.contentLength ?? 0;
            onProgress(total > 0 ? 0 : null);
          } else if (event.event === 'Progress') {
            received += event.data.chunkLength;
            onProgress(total > 0 ? Math.min(99, Math.round((received / total) * 100)) : null);
          } else {
            onProgress(100);
          }
        });
      },
    };
  },
  async relaunch() {
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  },
};

/** 全局单例：非桌面宿主下为 unsupported。 */
export const updater = createUpdaterStore(isDesktopHost() ? tauriUpdaterApi : null);

export function useUpdater(): UpdaterState {
  return useSyncExternalStore(updater.subscribe, updater.getState);
}
