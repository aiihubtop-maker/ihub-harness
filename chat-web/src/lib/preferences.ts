export type ThemePreference = 'system' | 'light' | 'dark';
export type SendShortcut = 'enter' | 'ctrl_enter';
export type SendMode = 'queue' | 'immediate';

export interface UserPreferences {
  theme: ThemePreference;
  sendShortcut: SendShortcut;
  sendMode: SendMode;
  /** 是否显示变更记录等内部调试元信息，默认关闭。 */
  showDebugInfo: boolean;
}

const STORAGE_KEY = 'ihub_chat_prefs_v1';

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: 'system',
  sendShortcut: 'enter',
  sendMode: 'queue',
  showDebugInfo: false,
};

export function loadPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      theme: parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system'
        ? parsed.theme
        : DEFAULT_PREFERENCES.theme,
      sendShortcut: parsed.sendShortcut === 'ctrl_enter' || parsed.sendShortcut === 'enter'
        ? parsed.sendShortcut
        : DEFAULT_PREFERENCES.sendShortcut,
      sendMode: parsed.sendMode === 'immediate' || parsed.sendMode === 'queue'
        ? parsed.sendMode
        : DEFAULT_PREFERENCES.sendMode,
      showDebugInfo: parsed.showDebugInfo === true,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function savePreferences(prefs: UserPreferences): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略隐私模式或配额异常
  }
}

export function applyTheme(theme: ThemePreference): void {
  const root = document.documentElement;
  const prefersDark = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const useDark = theme === 'dark' || (theme === 'system' && prefersDark);
  root.classList.toggle('dark', useDark);
}
