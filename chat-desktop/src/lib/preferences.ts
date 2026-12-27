export type ThemePreference = 'system' | 'light' | 'dark';
export type SendShortcut = 'enter' | 'ctrl_enter';
export type SendMode = 'queue' | 'immediate';

export interface SkillMarketSource {
  id: string;
  url: string;
  name?: string;
  enabled: boolean;
}

export interface UserPreferences {
  theme: ThemePreference;
  sendShortcut: SendShortcut;
  sendMode: SendMode;
  /** 是否显示变更记录等内部调试元信息，默认关闭。 */
  showDebugInfo: boolean;
  /** 技能市场远端 JSON 地址列表，用户可自由添加、启停与删除。 */
  skillMarkets: SkillMarketSource[];
}

const STORAGE_KEY = 'ihub_chat_prefs_v1';

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: 'system',
  sendShortcut: 'enter',
  sendMode: 'queue',
  showDebugInfo: false,
  skillMarkets: [],
};

function sanitizeSkillMarkets(raw: unknown): SkillMarketSource[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SkillMarketSource[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<SkillMarketSource>;
    const url = typeof obj.url === 'string' ? obj.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `mkt_${out.length}_${Date.now()}`,
      url,
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined,
      enabled: obj.enabled !== false,
    });
  }
  return out;
}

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
      skillMarkets: sanitizeSkillMarkets(parsed.skillMarkets),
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
