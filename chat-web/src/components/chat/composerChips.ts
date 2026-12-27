/**
 * Composer 行内胶囊（contentEditable 原子节点）工具函数。
 * 保持零第三方依赖：统一创建不可编辑胶囊节点、按光标位置插入、序列化正文以及同步状态集合。
 */

export type InlineChipKind = 'file' | 'folder' | 'mcp' | 'slash';

export interface InlineChipPayload {
  kind: InlineChipKind;
  label: string;
  /** slash 为命令名（如 /compact）；mcp 为服务名 */
  value: string;
  /** mcp 专用：唯一键（远程 MCP id） */
  key?: string;
}

export interface SerializedComposer {
  text: string;
  mcpIds: string[];
  slash: string;
  hasContent: boolean;
}

const CLOUD_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';

const SPARKLES_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>';

const CLOSE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

function chipToneClass(kind: InlineChipKind): string {
  if (kind === 'slash') {
    return 'bg-blue-500/10 text-blue-600 dark:bg-blue-500/20 dark:text-blue-400 font-mono';
  }
  return 'bg-primary/10 text-primary';
}

export function createInlineChipElement(
  payload: InlineChipPayload,
  onRemove?: (el: HTMLElement) => void,
): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.chipKind = payload.kind;
  chip.dataset.chipValue = payload.value;
  if (payload.key) chip.dataset.chipKey = payload.key;
  chip.title = payload.kind === 'mcp' ? `@${payload.value}` : payload.value;
  chip.className = [
    'group/chip relative mx-0.5 inline-flex h-[22px] max-w-[220px] select-none items-center gap-1',
    'overflow-hidden rounded-md px-1.5 align-middle text-[13px] font-medium leading-none',
    chipToneClass(payload.kind),
  ].join(' ');

  const icon = document.createElement('span');
  icon.className = 'inline-flex shrink-0 items-center';
  icon.innerHTML = payload.kind === 'slash' ? SPARKLES_ICON_SVG : CLOUD_ICON_SVG;
  chip.appendChild(icon);

  const label = document.createElement('span');
  label.className = 'truncate leading-none';
  label.textContent = payload.label;
  chip.appendChild(label);

  if (onRemove) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', `移除 ${payload.label}`);
    closeBtn.className = [
      'pointer-events-none absolute inset-y-0 right-0 flex items-center pl-2.5 pr-1',
      'bg-gradient-to-l from-background via-background/95 to-transparent text-muted-foreground',
      'opacity-0 transition-opacity hover:text-foreground',
      'group-hover/chip:pointer-events-auto group-hover/chip:opacity-100',
    ].join(' ');
    closeBtn.innerHTML = CLOSE_ICON_SVG;
    closeBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onRemove(chip);
    });
    chip.appendChild(closeBtn);
  }

  return chip;
}

function serializeNode(
  node: Node,
  out: { parts: string[]; mcpIds: string[]; slash: string },
): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = (node.nodeValue ?? '').replace(/\u200B/g, '').replace(/\u00A0/g, ' ');
    if (text) out.parts.push(text);
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as HTMLElement;
  const kind = el.dataset.chipKind as InlineChipKind | undefined;
  if (kind) {
    const value = el.dataset.chipValue ?? '';
    if (kind === 'mcp') {
      const key = el.dataset.chipKey ?? '';
      if (key && !out.mcpIds.includes(key)) out.mcpIds.push(key);
      out.parts.push(`@${value}`);
    } else if (kind === 'slash') {
      if (!out.slash) out.slash = value;
    }
    return;
  }
  if (el.tagName === 'BR') {
    out.parts.push('\n');
    return;
  }
  const isBlock = el.tagName === 'DIV' || el.tagName === 'P';
  if (isBlock && out.parts.length > 0 && !out.parts[out.parts.length - 1].endsWith('\n')) {
    out.parts.push('\n');
  }
  for (const child of Array.from(el.childNodes)) {
    serializeNode(child, out);
  }
}

export function serializeEditor(root: HTMLElement | null): SerializedComposer {
  if (!root) {
    return { text: '', mcpIds: [], slash: '', hasContent: false };
  }
  const acc: { parts: string[]; mcpIds: string[]; slash: string } = { parts: [], mcpIds: [], slash: '' };
  for (const child of Array.from(root.childNodes)) {
    serializeNode(child, acc);
  }
  const rawText = acc.parts.join('');
  const text = rawText.replace(/\r/g, '').replace(/^\n$/, '');
  const hasContent = Boolean(text.trim() || acc.mcpIds.length > 0 || acc.slash);
  return {
    text,
    mcpIds: acc.mcpIds,
    slash: acc.slash,
    hasContent,
  };
}

export function getTextBeforeCaret(root: HTMLElement): { node: Text; offset: number; before: string } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return null;
  if (range.startContainer.nodeType !== Node.TEXT_NODE) return null;
  const textNode = range.startContainer as Text;
  const offset = range.startOffset;
  return {
    node: textNode,
    offset,
    before: (textNode.nodeValue ?? '').slice(0, offset),
  };
}

export function insertChipAtRange(
  root: HTMLElement,
  range: Range | null,
  chip: HTMLElement,
): void {
  const sel = window.getSelection();
  let targetRange = range;
  if (!targetRange || !root.contains(targetRange.startContainer)) {
    targetRange = document.createRange();
    targetRange.selectNodeContents(root);
    targetRange.collapse(false);
  }
  targetRange.deleteContents();
  const spacer = document.createTextNode('\u00A0');
  targetRange.insertNode(spacer);
  targetRange.insertNode(chip);

  const next = document.createRange();
  next.setStartAfter(spacer);
  next.collapse(true);
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(next);
  }
}
