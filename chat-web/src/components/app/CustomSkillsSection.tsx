import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import {
  BUILTIN_SKILL_COMMANDS, loadCustomSkills, normalizeSkillCommand, saveCustomSkills,
  type CustomSkillItem,
} from '@/lib/skills';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

interface SkillForm {
  editingId: string | null;
  command: string;
  name: string;
  description: string;
  template: string;
}

const EMPTY_FORM: SkillForm = {
  editingId: null,
  command: '',
  name: '',
  description: '',
  template: '',
};

export function CustomSkillsSection() {
  const [skills, setSkills] = useState<CustomSkillItem[]>(() => loadCustomSkills());
  const [form, setForm] = useState<SkillForm | null>(null);
  const [error, setError] = useState('');

  const persist = (next: CustomSkillItem[]) => {
    setSkills(next);
    saveCustomSkills(next);
  };

  const handleSave = () => {
    if (!form) return;
    setError('');
    const cmd = normalizeSkillCommand(form.command);
    if (!cmd || cmd === '/') {
      setError('请填写有效的指令名（例如 /review）');
      return;
    }
    if (BUILTIN_SKILL_COMMANDS.has(cmd)) {
      setError(`「${cmd}」是系统内置指令，请换一个名称`);
      return;
    }
    if (!form.template.trim()) {
      setError('请填写技能提示词模板');
      return;
    }
    if (skills.some((s) => s.command === cmd && s.id !== form.editingId)) {
      setError(`指令「${cmd}」已存在`);
      return;
    }
    const name = form.name.trim() || cmd.slice(1);
    const description = form.description.trim();
    if (form.editingId) {
      persist(skills.map((s) => (s.id === form.editingId
        ? { ...s, command: cmd, name, description, template: form.template }
        : s)));
    } else {
      persist([
        ...skills,
        {
          id: `sk_${Date.now().toString(36)}`,
          command: cmd,
          name,
          description,
          template: form.template,
          enabled: true,
        },
      ]);
    }
    setForm(null);
  };

  return (
    <div className="space-y-2.5 pt-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-foreground">自定义技能指令</div>
          <div className="text-[11px] text-muted-foreground">
            保存在本机浏览器，输入 <code className="font-mono">/</code> 即可快捷调用，支持 <code className="font-mono">{'{{input}}'}</code> 占位符。
          </div>
        </div>
        {!form && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => { setForm({ ...EMPTY_FORM }); setError(''); }}
          >
            <Plus className="size-3.5" />
            添加技能
          </Button>
        )}
      </div>

      {form && (
        <div className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3.5 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label htmlFor="sk-cmd" className="text-[11px] font-medium text-foreground">指令名 *</label>
              <Input
                id="sk-cmd"
                value={form.command}
                onChange={(e) => setForm({ ...form, command: e.target.value })}
                placeholder="/review"
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="sk-name" className="text-[11px] font-medium text-foreground">名称</label>
              <Input
                id="sk-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="代码审查"
                className="h-8 text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="sk-desc" className="text-[11px] font-medium text-foreground">简短描述</label>
            <Input
              id="sk-desc"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="检查 Bug、边界条件与性能风险"
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="sk-tpl" className="text-[11px] font-medium text-foreground">提示词模板 *</label>
            <Textarea
              id="sk-tpl"
              rows={3}
              value={form.template}
              onChange={(e) => setForm({ ...form, template: e.target.value })}
              placeholder={'请用简洁中文审查以下内容，指出潜在 Bug 与优化建议：\n\n{{input}}'}
              className="text-xs"
            />
          </div>
          {error && <div className="text-[11px] text-destructive">{error}</div>}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => { setForm(null); setError(''); }}>
              取消
            </Button>
            <Button type="button" size="sm" variant="primary" onClick={handleSave}>
              保存技能
            </Button>
          </div>
        </div>
      )}

      {skills.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-[11px] text-muted-foreground">
          还没有自定义技能指令，点击右上角「添加技能」创建
        </div>
      ) : (
        <div className="divide-y divide-border/70 rounded-xl border border-border bg-background">
          {skills.map((sk) => (
            <div key={sk.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium text-foreground">{sk.name}</span>
                  <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-primary">
                    {sk.command}
                  </code>
                </div>
                <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                  {sk.description || sk.template}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  role="switch"
                  aria-checked={sk.enabled}
                  aria-label={`启用 ${sk.name}`}
                  onClick={() => persist(skills.map((s) => (s.id === sk.id ? { ...s, enabled: !s.enabled } : s)))}
                  className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                    sk.enabled ? 'justify-end bg-primary' : 'justify-start bg-muted-foreground/30'
                  }`}
                >
                  <span className="size-4 rounded-full bg-white shadow-xs" />
                </button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0"
                  aria-label={`编辑 ${sk.name}`}
                  onClick={() => {
                    setError('');
                    setForm({
                      editingId: sk.id,
                      command: sk.command,
                      name: sk.name,
                      description: sk.description,
                      template: sk.template,
                    });
                  }}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                  aria-label={`删除 ${sk.name}`}
                  onClick={() => persist(skills.filter((s) => s.id !== sk.id))}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default CustomSkillsSection;
