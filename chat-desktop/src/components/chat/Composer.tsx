import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowUp, AtSign, Cloud, FileText, Folder, Loader2, Plus, Sparkles, Terminal, X } from 'lucide-react';
import type { SendMode, SendShortcut } from '@/lib/preferences';
import { Button } from '@/components/ui/button';
import { DesktopPicker, useDesktopAccess } from '@/components/app/DesktopTools';
import { isDesktopHost } from '@/desktop/host';
import ModelThinkingSelect, { type ModelOption } from '@/components/chat/ModelThinkingSelect';
import {
  createInlineChipElement,
  extractPathLabel,
  getTextBeforeCaret,
  insertChipAtRange,
  serializeEditor,
} from '@/components/chat/composerChips';
import { cn } from '@/lib/utils';
import { loadCustomSkills, SKILLS_CHANGED_EVENT } from '@/lib/skills';
import { Tip } from '@/components/ui/tooltip';

export type { ModelOption, ThinkingOption } from '@/components/chat/ModelThinkingSelect';

export type ThinkingLevel = string;

export interface AttachedPathItem {
  kind: 'file' | 'folder';
  path: string;
}

export interface SlashCommandItem {
  name: string;
  desc: string;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  { name: '/compact', desc: '压缩较早对话上下文，生成摘要锚点' },
];

export interface McpMentionItem {
  /** 唯一键，格式：`remote:<id>` 或 `local:<id>`。 */
  key: string;
  id: string;
  name: string;
  source: 'remote' | 'local';
  toolCount: number;
}

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  /** 可选传入按编辑器文档顺序序列化后的最终正文（含行内文件路径与 @MCP）。 */
  onSend: (serialized?: string) => void;
  disabled?: boolean;
  busy?: boolean;
  queuedMessages?: string[];
  onRemoveQueued?: (index: number) => void;
  sendShortcut?: SendShortcut;
  sendMode?: SendMode;
  localAllowed?: boolean;
  modelOptions?: ModelOption[];
  selectedModelId?: string;
  thinkingLevel?: ThinkingLevel;
  /** 同时切换模型与思考等级。 */
  onChangeModel?: (modelId: string, thinkingLevel: string) => void;
  /** 可供本轮 `@` 指定的云端 + 本机 MCP 服务。 */
  mcpItems?: McpMentionItem[];
  selectedMcpKeys?: string[];
  onChangeSelectedMcpKeys?: (keys: string[]) => void;
  /** 当前用户本轮已选中的快捷指令（渲染为行内胶囊标签）。 */
  selectedSlash?: string;
  onChangeSelectedSlash?: (cmd: string) => void;
  /** 本轮附加的文件/文件夹路径（仅桌面端）。 */
  attachedPaths?: AttachedPathItem[];
  onChangeAttachedPaths?: (items: AttachedPathItem[]) => void;
  /** 新会话时输入区居中展示（不占底部通栏），进入会话后回到底部。 */
  centered?: boolean;
}

interface TriggerRange {
  node: Text;
  start: number;
  end: number;
  query: string;
}

/** 输入区：基于轻量 contentEditable 支持行内原子胶囊（文件/文件夹/技能/@MCP）。 */
export function Composer({
  value, onChange, onSend, disabled, busy = false,
  queuedMessages = [], onRemoveQueued, sendShortcut = 'enter', sendMode = 'queue',
  localAllowed,
  modelOptions = [], selectedModelId = '', thinkingLevel = 'off', onChangeModel,
  mcpItems = [], selectedMcpKeys = [], onChangeSelectedMcpKeys,
  selectedSlash = '', onChangeSelectedSlash,
  attachedPaths = [], onChangeAttachedPaths,
  centered = false,
}: ComposerProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const savedRangeRef = useRef<Range | null>(null);
  const [hasContent, setHasContent] = useState(Boolean(value.trim() || selectedSlash || attachedPaths.length > 0));
  const [mentionRange, setMentionRange] = useState<TriggerRange | null>(null);
  const [slashRange, setSlashRange] = useState<TriggerRange | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [customSkills, setCustomSkills] = useState(() => loadCustomSkills());
  useEffect(() => {
    const sync = () => setCustomSkills(loadCustomSkills());
    window.addEventListener(SKILLS_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(SKILLS_CHANGED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  const allSlashCommands = useMemo<SlashCommandItem[]>(() => [
    ...SLASH_COMMANDS,
    ...customSkills
      .filter((s) => s.enabled)
      .map((s) => ({ name: s.command, desc: s.description || s.name })),
  ], [customSkills]);
  const plusWrapRef = useRef<HTMLDivElement>(null);

  const desktop = useDesktopAccess();
  // 仅在已授权且实际模式受限时渲染工作区/权限选择器；完全访问或未授权时不占位。
  const showDesktopPicker = Boolean(localAllowed) && isDesktopHost() && desktop.activeMode !== 'full_access';

  const selectedMcpSet = useMemo(() => new Set(selectedMcpKeys), [selectedMcpKeys]);

  const syncFromDom = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const state = serializeEditor(el);
    setHasContent(state.hasContent);
    onChange(state.text);
    onChangeAttachedPaths?.(state.paths);
    onChangeSelectedMcpKeys?.(state.mcpKeys);
    onChangeSelectedSlash?.(state.slash);
  }, [onChange, onChangeAttachedPaths, onChangeSelectedMcpKeys, onChangeSelectedSlash]);

  const removeChipElement = useCallback((chip: HTMLElement) => {
    chip.remove();
    syncFromDom();
    requestAnimationFrame(() => editorRef.current?.focus());
  }, [syncFromDom]);

  const saveCurrentRange = () => {
    const el = editorRef.current;
    if (!el) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
    } else {
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      savedRangeRef.current = r;
    }
  };

  const detectTriggers = useCallback(() => {
    const el = editorRef.current;
    if (!el || composingRef.current) return;
    const ctx = getTextBeforeCaret(el);
    if (!ctx) {
      setMentionRange(null);
      setSlashRange(null);
      return;
    }
    const { node, offset, before } = ctx;

    // 检测 @MCP
    if (mcpItems.length > 0 && onChangeSelectedMcpKeys) {
      const mentionMatch = before.match(/(?:^|\s)@([^\s@]*)$/);
      if (mentionMatch) {
        const query = mentionMatch[1] ?? '';
        setMentionRange({ node, start: offset - query.length - 1, end: offset, query });
        setSlashRange(null);
        setActiveIndex(0);
        return;
      }
    }
    setMentionRange(null);

    // 检测 /指令
    const slashMatch = before.match(/(?:^|\s)\/([^\s/]*)$/);
    if (slashMatch) {
      const query = `/${slashMatch[1] ?? ''}`.toLowerCase();
      setSlashRange({ node, start: offset - query.length, end: offset, query });
      setSlashIndex(0);
      return;
    }
    setSlashRange(null);
    setSlashDismissed(false);
  }, [mcpItems.length, onChangeSelectedMcpKeys]);

  // 外部重置（如发送完成后清空所有状态）时同步清空 contentEditable
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    if (!value && !selectedSlash && attachedPaths.length === 0 && selectedMcpKeys.length === 0) {
      if (el.childNodes.length > 0) {
        el.innerHTML = '';
        setHasContent(false);
        setMentionRange(null);
        setSlashRange(null);
      }
    }
  }, [value, selectedSlash, attachedPaths.length, selectedMcpKeys.length]);

  useEffect(() => {
    if (!plusMenuOpen) return undefined;
    const onDown = (e: MouseEvent) => {
      if (plusWrapRef.current && !plusWrapRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPlusMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [plusMenuOpen]);

  const insertPlainTrigger = (ch: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    let range = savedRangeRef.current;
    if (!range || !el.contains(range.startContainer)) {
      range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
    }
    const textNode = document.createTextNode(ch);
    range.deleteContents();
    range.insertNode(textNode);
    const next = document.createRange();
    next.setStart(textNode, textNode.length);
    next.collapse(true);
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(next);
    }
    syncFromDom();
    detectTriggers();
  };

  const pickNativePath = async (kind: 'file' | 'folder') => {
    setPlusMenuOpen(false);
    if (!onChangeAttachedPaths || !isDesktopHost()) return;
    try {
      const selected = await invoke<string | null>('local_pick_path', { folder: kind === 'folder' });
      const cleaned = selected?.trim();
      if (!cleaned) return;
      const el = editorRef.current;
      if (!el) return;
      const chip = createInlineChipElement(
        { kind, label: extractPathLabel(cleaned), value: cleaned },
        removeChipElement,
      );
      insertChipAtRange(el, savedRangeRef.current, chip);
      syncFromDom();
    } catch {
      // 用户取消或非 Windows 宿主时静默忽略
    } finally {
      requestAnimationFrame(() => editorRef.current?.focus());
    }
  };

  const slashCandidates = useMemo(() => {
    if (!slashRange) return [];
    const q = slashRange.query.trim().toLowerCase();
    return allSlashCommands.filter((cmd) => cmd.name.startsWith(q) && cmd.name !== q);
  }, [slashRange, allSlashCommands]);
  const showSlashMenu = slashCandidates.length > 0 && !slashDismissed && !mentionRange;

  const mentionCandidates = useMemo(() => {
    if (!mentionRange || mcpItems.length === 0) return [];
    const q = mentionRange.query.trim().toLowerCase();
    return mcpItems.filter((item) => !q || item.name.toLowerCase().includes(q));
  }, [mentionRange, mcpItems]);
  const showMentionMenu = Boolean(mentionRange && mentionCandidates.length > 0);

  const pickSlash = (cmd: SlashCommandItem) => {
    const el = editorRef.current;
    if (!el) return;
    let range: Range | null = null;
    if (slashRange && el.contains(slashRange.node)) {
      range = document.createRange();
      range.setStart(slashRange.node, slashRange.start);
      range.setEnd(slashRange.node, Math.min(slashRange.end, slashRange.node.length));
    }
    const chip = createInlineChipElement(
      { kind: 'slash', label: cmd.name, value: cmd.name },
      removeChipElement,
    );
    insertChipAtRange(el, range, chip);
    setSlashRange(null);
    setSlashIndex(0);
    setSlashDismissed(true);
    syncFromDom();
    requestAnimationFrame(() => editorRef.current?.focus());
  };

  const pickMention = (item: McpMentionItem) => {
    const el = editorRef.current;
    if (!el || !onChangeSelectedMcpKeys) return;
    let range: Range | null = null;
    if (mentionRange && el.contains(mentionRange.node)) {
      range = document.createRange();
      range.setStart(mentionRange.node, mentionRange.start);
      range.setEnd(mentionRange.node, Math.min(mentionRange.end, mentionRange.node.length));
    }
    const chip = createInlineChipElement(
      { kind: 'mcp', label: `@${item.name}`, value: item.name, key: item.key, source: item.source },
      removeChipElement,
    );
    insertChipAtRange(el, range, chip);
    setMentionRange(null);
    syncFromDom();
    requestAnimationFrame(() => editorRef.current?.focus());
  };

  const triggerSend = () => {
    const state = serializeEditor(editorRef.current);
    if (!state.hasContent && !value.trim() && !selectedSlash && attachedPaths.length === 0) return;
    onSend(state.text);
  };

  const canSend = !disabled && (hasContent || Boolean(value.trim()) || Boolean(selectedSlash) || attachedPaths.length > 0);
  const placeholderText = busy
    ? (sendMode === 'immediate'
      ? `生成中… 输入内容按 ${sendShortcut === 'ctrl_enter' ? 'Ctrl+Enter' : 'Enter'} 立即发送`
      : `生成中… 输入内容按 ${sendShortcut === 'ctrl_enter' ? 'Ctrl+Enter' : 'Enter'} 加入待发送队列`)
    : (sendShortcut === 'ctrl_enter'
      ? '输入消息，Ctrl+Enter 发送，Enter 换行'
      : '输入消息，Enter 发送，Shift+Enter 换行');

  return (
    <div
      className={cn(
        'px-4 py-3',
        // 居中模式不占底部通栏：去掉顶边线与半透明底，输入框直接浮在内容区中间；
        // mb-auto 与空状态占位的 mt-auto 一起把「占位文字 + 输入框」整体垂直居中
        centered ? 'mb-auto' : 'border-t border-border bg-background/80 backdrop-blur',
      )}
    >
      <div
        className={cn(
          'mx-auto flex w-full flex-col gap-2',
          // 居中时收窄成首屏输入框宽度（太宽会像一条通栏）；有会话后回到正文列宽
          centered ? 'max-w-2xl' : 'max-w-[var(--message-max-width)]',
        )}
      >
        {queuedMessages.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-[11px] text-muted-foreground">待发送（{queuedMessages.length}）：</span>
            {queuedMessages.map((msg, idx) => (
              <Tip key={`${idx}-${msg.slice(0, 12)}`} label={msg}>
                <span
                  className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-[11px] text-foreground"
                >
                  <span className="truncate">{msg}</span>
                  {onRemoveQueued && (
                    <button
                      type="button"
                      aria-label="移除待发送消息"
                      onClick={() => onRemoveQueued(idx)}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </span>
              </Tip>
            ))}
          </div>
        )}

        <div className="relative rounded-2xl border border-border bg-background shadow-sm transition-colors focus-within:border-primary/60">
          {showSlashMenu && (
            <div className="absolute bottom-full left-0 z-30 mb-1.5 w-80 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg">
              <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">
                快捷指令
              </div>
              {slashCandidates.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickSlash(cmd);
                  }}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                    idx === slashIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                  )}
                >
                  <code className="font-semibold text-primary">{cmd.name}</code>
                  <span className="truncate text-[10px] text-muted-foreground">{cmd.desc}</span>
                </button>
              ))}
            </div>
          )}
          {showMentionMenu && (
            <div className="absolute bottom-full left-0 z-30 mb-1.5 w-80 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg">
              <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">
                选择本轮启用的 MCP 服务（仅本轮生效）
              </div>
              {mentionCandidates.map((item, idx) => {
                const isSelected = selectedMcpSet.has(item.key);
                return (
                  <button
                    key={item.key}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pickMention(item);
                    }}
                    className={cn(
                      'flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                      idx === activeIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {item.source === 'remote'
                        ? <Cloud className="size-3.5 shrink-0 text-primary" />
                        : <Terminal className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />}
                      <span className="truncate font-medium">{item.name}</span>
                      <span className="shrink-0 rounded bg-muted px-1 py-0 text-[9px] text-muted-foreground">
                        {item.source === 'remote' ? '云端' : '本机'}
                      </span>
                    </span>
                    <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                      {isSelected ? '已选' : `${item.toolCount} 工具`}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          <div
            ref={editorRef}
            contentEditable={!disabled}
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label="消息输入框"
            data-empty={hasContent ? 'false' : 'true'}
            data-placeholder={placeholderText}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              syncFromDom();
              detectTriggers();
            }}
            onInput={() => {
              if (composingRef.current) return;
              syncFromDom();
              detectTriggers();
            }}
            onClick={() => detectTriggers()}
            onKeyUp={(e) => {
              if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
                detectTriggers();
              }
            }}
            onPaste={(e) => {
              e.preventDefault();
              const plain = e.clipboardData?.getData('text/plain') ?? '';
              if (!plain) return;
              if (document.execCommand) {
                document.execCommand('insertText', false, plain);
              }
              syncFromDom();
              detectTriggers();
            }}
            onKeyDown={(e) => {
              if (composingRef.current || e.nativeEvent.isComposing) return;

              // 光标紧跟原子胶囊后按 Backspace，整体删除该胶囊
              if (e.key === 'Backspace') {
                const sel = window.getSelection();
                const el = editorRef.current;
                if (sel && sel.isCollapsed && el && sel.rangeCount > 0) {
                  const range = sel.getRangeAt(0);
                  let prev: Node | null = null;
                  if (range.startContainer === el && range.startOffset > 0) {
                    prev = el.childNodes[range.startOffset - 1] ?? null;
                  } else if (range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset === 0) {
                    prev = range.startContainer.previousSibling;
                  }
                  if (prev instanceof HTMLElement && prev.dataset.chipKind) {
                    e.preventDefault();
                    prev.remove();
                    syncFromDom();
                    detectTriggers();
                    return;
                  }
                }
              }

              if (showSlashMenu) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIndex((prev) => (prev + 1) % slashCandidates.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIndex((prev) => (prev - 1 + slashCandidates.length) % slashCandidates.length);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  e.stopPropagation();
                  pickSlash(slashCandidates[slashIndex] ?? slashCandidates[0]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSlashDismissed(true);
                  return;
                }
              }
              if (showMentionMenu) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev + 1) % mentionCandidates.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  e.stopPropagation();
                  pickMention(mentionCandidates[activeIndex] ?? mentionCandidates[0]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setMentionRange(null);
                  return;
                }
              }
              const trigger = sendShortcut === 'ctrl_enter'
                ? e.key === 'Enter' && (e.ctrlKey || e.metaKey)
                : e.key === 'Enter' && !e.shiftKey;
              if (trigger && !showSlashMenu && !showMentionMenu) {
                e.preventDefault();
                if (canSend) triggerSend();
              }
            }}
            className={cn(
              'ihub-scroll-thin min-h-[72px] max-h-[180px] w-full overflow-y-auto whitespace-pre-wrap break-words rounded-2xl px-3 py-2.5 text-sm leading-6 text-foreground outline-none',
              'data-[empty=true]:before:pointer-events-none data-[empty=true]:before:text-muted-foreground data-[empty=true]:before:content-[attr(data-placeholder)]',
              disabled && 'cursor-not-allowed opacity-60',
            )}
          />
          <div className="flex items-center gap-2 px-2 pb-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <div ref={plusWrapRef} className="relative shrink-0">
                {plusMenuOpen && (
                  <div className="absolute bottom-full left-0 z-40 mb-1.5 w-44 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg">
                    <div className="px-2.5 py-1 text-[10px] font-medium text-muted-foreground">
                      添加上下文
                    </div>
                    {onChangeAttachedPaths && (
                      <>
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            void pickNativePath('file');
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                        >
                          <FileText className="size-3.5 text-muted-foreground" />
                          <span>文件</span>
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            void pickNativePath('folder');
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                        >
                          <Folder className="size-3.5 text-muted-foreground" />
                          <span>文件夹</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setPlusMenuOpen(false);
                        setSlashDismissed(false);
                        setMentionRange(null);
                        insertPlainTrigger('/');
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                    >
                      <Sparkles className="size-3.5 text-muted-foreground" />
                      <span>技能</span>
                    </button>
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setPlusMenuOpen(false);
                        if (mcpItems.length > 0 && onChangeSelectedMcpKeys) {
                          const hasText = Boolean(serializeEditor(editorRef.current).text.trim());
                          insertPlainTrigger(hasText ? ' @' : '@');
                        }
                      }}
                      disabled={mcpItems.length === 0}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-40"
                    >
                      <AtSign className="size-3.5 text-muted-foreground" />
                      <span>MCP</span>
                    </button>
                  </div>
                )}
                <Tip label="添加上下文">
                  <button
                    type="button"
                    aria-label="添加上下文"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      saveCurrentRange();
                    }}
                    onClick={() => setPlusMenuOpen((prev) => !prev)}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted/40 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Plus className="size-4" />
                  </button>
                </Tip>
              </div>
              {showDesktopPicker && <DesktopPicker />}
              {modelOptions.length > 0 && onChangeModel && (
                <ModelThinkingSelect
                  modelOptions={modelOptions}
                  selectedModelId={selectedModelId}
                  thinkingLevel={thinkingLevel}
                  onChange={onChangeModel}
                />
              )}
            </div>
            <div className="flex shrink-0 gap-2">
            <Tip label={busy ? (hasContent ? '加入待发送队列' : '生成中…（输入后点击可加入待发送队列）') : '发送'}>
              <span className="inline-flex">
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => {
                    if (canSend) triggerSend();
                  }}
                  disabled={disabled || (!busy && !canSend)}
                  aria-label={busy ? '加入待发送队列' : '发送'}
                  className="group/send"
                >
                  {busy ? (
                    <>
                      <Loader2 className="animate-spin group-hover/send:hidden" />
                      <ArrowUp className="hidden group-hover/send:block" />
                    </>
                  ) : (
                    <ArrowUp />
                  )}
                </Button>
              </span>
            </Tip>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default Composer;
