/**
 * 用户自定义技能指令（纯前端 localStorage 持久化）。
 * 支持 `/command` 快捷触发、启用/停用、编辑与删除，发送时将模板与用户输入拼装。
 */

export interface CustomSkillItem {
  id: string;
  /** 以 `/` 开头的指令名，例如 `/review` */
  command: string;
  name: string;
  description: string;
  /** Prompt 模板，支持 `{{input}}` 占位符 */
  template: string;
  enabled: boolean;
}

const STORAGE_KEY = 'ihub_custom_skills';
export const SKILLS_CHANGED_EVENT = 'ihub:skills-changed';
export const BUILTIN_SKILL_COMMANDS = new Set(['/compact']);

export function normalizeSkillCommand(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, '-');
  if (!cleaned) return '';
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

export function loadCustomSkills(): CustomSkillItem[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is CustomSkillItem => Boolean(item && typeof item === 'object' && item.command && item.template))
      .map((item) => ({
        id: String(item.id || item.command),
        command: normalizeSkillCommand(String(item.command)),
        name: String(item.name || item.command).trim(),
        description: String(item.description || '').trim(),
        template: String(item.template),
        enabled: item.enabled !== false,
      }));
  } catch {
    return [];
  }
}

export function saveCustomSkills(list: CustomSkillItem[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT));
    }
  } catch {
    // ignore storage quota errors
  }
}

export function expandSkillTemplate(template: string, userInput: string): string {
  const tpl = template.trim();
  const input = userInput.trim();
  if (!tpl) return input;
  if (tpl.includes('{{input}}')) {
    return tpl.replace(/\{\{input\}\}/g, input);
  }
  return input ? `${tpl}\n\n${input}` : tpl;
}
