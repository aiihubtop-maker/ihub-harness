/**
 * 纯 SSE 解析器：支持事件跨 chunk 分段、多行 data、注释心跳、event/id 字段。
 *
 * 不依赖浏览器 EventSource，因为 SSE 需要携带 Bearer 头，
 * 而 EventSource 不支持自定义请求头。
 */

export interface ParsedSSEEvent {
  id: string;
  event: string;
  data: unknown;
}

export type SSEPush = (chunk: string) => ParsedSSEEvent[];

export function createSSEParser(): SSEPush {
  let buffer = '';
  return function push(chunk: string) {
    buffer += chunk;
    const events: ParsedSSEEvent[] = [];
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const ev = parseBlock(raw);
      if (ev) events.push(ev);
    }
    // 兼容 \r\n 分隔
    while ((idx = buffer.indexOf('\r\n\r\n')) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 4);
      const ev = parseBlock(raw);
      if (ev) events.push(ev);
    }
    return events;
  };
}

function parseBlock(block: string): ParsedSSEEvent | null {
  let id = '';
  let event = '';
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue; // 心跳/注释
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  let data: unknown = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // 保留文本 data
  }
  return { id, event, data };
}
