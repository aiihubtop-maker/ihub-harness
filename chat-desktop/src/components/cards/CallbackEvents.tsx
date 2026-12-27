import { useEffect, useRef, useState } from 'react';
import { Loader2, ThumbsDown, ThumbsUp } from 'lucide-react';
import type { InteractiveEvent } from '@/lib/types';
import { executeCallbackFunc } from '@/lib/callbackFuncs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

export interface EventInputSpec {
  placeholder?: string;
  submitLabel?: string;
  event_name?: string;
  event_data?: Record<string, unknown>;
}

export interface EventSelectOption {
  label: string;
  value: string;
  event_name?: string;
  event_data?: Record<string, unknown>;
  /** 嵌套的 event_input：选中该选项后展开输入框再提交。 */
  event_input?: EventInputSpec;
  input?: EventInputSpec;
}

export interface CallbackPayload {
  type?: 'callback' | 'callback-func';
  target?: string;
  event_id: string;
  event_name: string;
  event_data?: Record<string, unknown>;
  value?: unknown;
}

export interface CallbackEventsProps {
  events: InteractiveEvent[];
  historical?: boolean;
  onCallback: (payload: CallbackPayload) => Promise<unknown> | void;
  /** 上报失败回调：用于把错误提示给用户，避免静默失败。 */
  onError?: (err: unknown, ctx?: { label?: string }) => void;
}

const CALLBACK_TYPES = new Set(['callback', 'callback-func', 'event_select', 'event_input']);
const executedCallbackFuncIds = new Set<string>();

export function isCallbackEvent(ev: InteractiveEvent): boolean {
  return CALLBACK_TYPES.has((ev.type || '').toLowerCase());
}

export function isInlineCallbackEvent(ev: InteractiveEvent): boolean {
  return (ev.type || '').toLowerCase() === 'callback';
}

/** 点赞/点踩属于同一互斥组：只识别这两类反馈事件。 */
type FeedbackKind = 'up' | 'down';

function feedbackKind(raw: Record<string, unknown>): FeedbackKind | null {
  const eventName = String(raw.event_name || '');
  const label = String(raw.label || '');
  if (eventName === 'feedback.up' || label === '👍') return 'up';
  if (eventName === 'feedback.down' || label === '👎') return 'down';
  return null;
}

const FEEDBACK_LABEL: Record<FeedbackKind, string> = { up: '点赞', down: '点踩' };

/**
 * 点赞/点踩互斥后的完成标记表：同组（feedback.*）里只保留选中项，
 * 其余反馈事件的完成标记一并清除，避免出现「赞和踩同时高亮」。
 */
export function feedbackExclusiveDone(
  doneMap: Record<string, string>,
  events: InteractiveEvent[],
  selectedId: string,
): Record<string, string> {
  const next = { ...doneMap };
  for (const ev of events) {
    if (ev.eventId === selectedId) continue;
    if (feedbackKind(getRaw(ev))) delete next[ev.eventId];
  }
  return next;
}

function renderCallbackContent(eventName: string, label: string, done = false) {
  if (eventName === 'feedback.up' || label === '👍') {
    return <ThumbsUp className="h-3.5 w-3.5" fill={done ? 'currentColor' : 'none'} />;
  }
  if (eventName === 'feedback.down' || label === '👎') {
    return <ThumbsDown className="h-3.5 w-3.5" fill={done ? 'currentColor' : 'none'} />;
  }
  return label;
}

function getRaw(ev: InteractiveEvent): Record<string, unknown> {
  return (ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) as Record<string, unknown>;
}

/**
 * 通用回调事件渲染器（由 AgentPlatform 下发）：
 * - callback：按钮直接回调
 * - callback-func：前端自动执行已注册函数并将结果静默上报（默认透传 master_agent）
 * - event_select：选项列表，支持选项内嵌套 event_input
 * - event_input：文本输入框 + 提交按钮
 */
export function CallbackEvents({ events, historical, onCallback, onError }: CallbackEventsProps) {
  const [doneMap, setDoneMap] = useState<Record<string, string>>({});
  const [pendingIds, setPendingIds] = useState<Record<string, boolean>>({});
  const [ripples, setRipples] = useState<Record<string, number>>({});
  const [shakeIds, setShakeIds] = useState<Record<string, boolean>>({});
  // 点赞/点踩互斥：选中的那一个生效，同组另一个不再渲染
  const [selectedFeedbackId, setSelectedFeedbackId] = useState('');
  const pendingRef = useRef<Set<string>>(new Set());
  const [expandedOpt, setExpandedOpt] = useState<Record<string, EventSelectOption | null>>({});
  const [inputs, setInputs] = useState<Record<string, string>>({});

  useEffect(() => {
    if (historical || !events.length) return;
    for (const ev of events) {
      if ((ev.type || '').toLowerCase() !== 'callback-func') continue;
      if (!ev.eventId || executedCallbackFuncIds.has(ev.eventId)) continue;
      const raw = getRaw(ev);
      if (!ev.persisted || !ev.actionable) continue;
      const status = String(ev.status || raw.status || '').toLowerCase();
      if (status && status !== 'pending') continue;
      const funcName = String(raw.func || raw.event_name || '').trim();
      const eventName = String(raw.event_name || funcName).trim();
      if (!funcName || !eventName) continue;
      const eventData = (raw.event_data && typeof raw.event_data === 'object'
        ? raw.event_data
        : undefined) as Record<string, unknown> | undefined;
      const args = (raw.args && typeof raw.args === 'object'
        ? raw.args
        : undefined) as Record<string, unknown> | undefined;
      const target = String(raw.target || 'master_agent').trim() || 'master_agent';
      executedCallbackFuncIds.add(ev.eventId);
      void executeCallbackFunc(funcName, args, {
        eventId: ev.eventId,
        eventName,
        eventData,
      }).then((res) => onCallback({
        type: 'callback-func',
        target,
        event_id: ev.eventId,
        event_name: eventName,
        event_data: eventData,
        value: res,
      })).catch((err) => onError?.(err));
    }
  }, [events, historical, onCallback, onError]);

  if (!events.length) return null;

  const savedFeedback = events.find((event) =>
    event.type === 'callback' && event.status === 'succeeded' && feedbackKind(getRaw(event)),
  );
  const visibleFeedbackId = savedFeedback?.eventId || selectedFeedbackId;

  const fire = (
    eventId: string,
    eventName: string,
    eventData?: Record<string, unknown>,
    value?: unknown,
    markKey?: string,
    kind?: FeedbackKind,
  ) => {
    const event = events.find((item) => item.eventId === eventId);
    if (!eventName || !event?.persisted || !event.actionable || event.status !== 'pending') return;
    if (kind && (visibleFeedbackId || events.some((ev) =>
      feedbackKind(getRaw(ev)) && pendingRef.current.has(ev.eventId)))) return;
    if (pendingRef.current.has(eventId)) return; // 提交中不重复触发
    pendingRef.current.add(eventId);
    setPendingIds((prev) => ({ ...prev, [eventId]: true }));
    // 每次点击生成新的涟漪序号：动画随 key 变化重播
    setRipples((prev) => ({ ...prev, [eventId]: (prev[eventId] || 0) + 1 }));
    // 乐观高亮：点击立刻有反馈，请求失败再回退
    setDoneMap((prev) => ({ ...prev, [eventId]: markKey || eventName }));
    if (kind) {
      // 互斥：只保留当前这一个，另一个按钮直接消失
      setSelectedFeedbackId(eventId);
      setDoneMap((prev) => feedbackExclusiveDone(prev, events, eventId));
    }
    void Promise.resolve(onCallback({ event_id: eventId, event_name: eventName, event_data: eventData, value }))
      .catch((err) => {
        setDoneMap((prev) => {
          const next = { ...prev };
          delete next[eventId];
          return next;
        });
        if (kind) {
          // 失败：恢复成两个未点击的状态，并让整组一起抖动提示失败
          setSelectedFeedbackId('');
          setShakeIds((prev) => {
            const next = { ...prev };
            for (const other of events) {
              if (feedbackKind(getRaw(other))) next[other.eventId] = true;
            }
            return next;
          });
        } else {
          setShakeIds((prev) => ({ ...prev, [eventId]: true }));
        }
        onError?.(err, { label: kind ? FEEDBACK_LABEL[kind] : undefined });
      })
      .finally(() => {
        pendingRef.current.delete(eventId);
        setPendingIds((prev) => {
          const next = { ...prev };
          delete next[eventId];
          return next;
        });
      });
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {events.map((ev) => {
        const raw = getRaw(ev);
        const type = (ev.type || '').toLowerCase();
        const eventName = String(raw.event_name || '');
        const eventData = (raw.event_data && typeof raw.event_data === 'object'
          ? raw.event_data
          : undefined) as Record<string, unknown> | undefined;
        const label = String(raw.label || eventName || '操作');
        const selected = (ev.result as { selected?: unknown } | undefined)?.selected;
        const activeMark = ev.status === 'succeeded' && typeof selected === 'string' ? selected : doneMap[ev.eventId];
        const kind = feedbackKind(raw);

        // 点赞/点踩互斥：选中一个后，同组另一个不再渲染
        if (kind && visibleFeedbackId && ev.eventId !== visibleFeedbackId) return null;

        if (type === 'callback') {
          const isDown = kind === 'down' || eventName === 'feedback.down' || label === '👎';
          const isIcon = kind !== null || eventName === 'feedback.up' || eventName === 'feedback.down' || label === '👍' || label === '👎';
          const title = kind ? FEEDBACK_LABEL[kind] : (eventName === 'feedback.up' || label === '👍' ? '点赞' : isDown ? '点踩' : label);
          const busy = Boolean(pendingIds[ev.eventId]);
          // 服务端已把事件标记为处理完成时同样显示为已完成，回读不会退回灰色
          const serverDone = ev.status === 'succeeded';
          const done = Boolean(activeMark) || serverDone;
          return (
            <Tip key={ev.eventId} label={title}>
              <span className="inline-flex">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || done || !ev.persisted || !ev.actionable || ev.status !== 'pending'}
                  className={cn(
                    'ihub-ripple px-2 transition-transform active:scale-90',
                    done
                      ? (isDown ? 'text-destructive' : 'text-primary')
                      : (isIcon ? 'text-muted-foreground hover:text-foreground' : ''),
                  )}
                  aria-label={title}
                  aria-pressed={done}
                  onClick={() => fire(ev.eventId, eventName, eventData, undefined, undefined, kind || undefined)}
                >
                  {ripples[ev.eventId] ? (
                    <span
                      key={`ripple-${ev.eventId}-${ripples[ev.eventId]}`}
                      className="ihub-ripple-dot"
                      aria-hidden
                    />
                  ) : null}
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <span
                      key={`icon-${ev.eventId}-${ripples[ev.eventId] || 0}`}
                      className={cn(
                        'inline-flex',
                        done && 'ihub-thumbs-pop',
                        shakeIds[ev.eventId] && 'ihub-thumbs-shake',
                      )}
                      onAnimationEnd={() => {
                        if (!shakeIds[ev.eventId]) return;
                        setShakeIds((prev) => {
                          const next = { ...prev };
                          delete next[ev.eventId];
                          return next;
                        });
                      }}
                    >
                      {renderCallbackContent(eventName, label, done)}
                    </span>
                  )}
                </Button>
              </span>
            </Tip>
          );
        }

        if (type === 'event_input' && ev.status === 'succeeded') {
          return <span key={ev.eventId} className="text-xs text-muted-foreground">{label} · 已提交</span>;
        }
        if (type === 'event_input') {
          const placeholder = String(raw.placeholder || label || '请输入内容');
          const submitLabel = String(raw.submitLabel || raw.submit_label || '提交');
          const val = inputs[ev.eventId] || '';
          return (
            <form
              key={ev.eventId}
              className="flex w-full max-w-sm items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = val.trim();
                if (!trimmed) return;
                fire(ev.eventId, eventName, eventData, trimmed, trimmed);
                setInputs((prev) => ({ ...prev, [ev.eventId]: '' }));
              }}
            >
              <Input
                value={val}
                onChange={(e) => setInputs((prev) => ({ ...prev, [ev.eventId]: e.target.value }))}
                placeholder={placeholder}
                className="h-8 text-xs"
              />
              <Button type="submit" size="sm" variant="primary" disabled={!val.trim() || !ev.actionable || !ev.persisted || ev.status !== 'pending' || Boolean(pendingIds[ev.eventId])}>
                {submitLabel}
              </Button>
            </form>
          );
        }

        if (type === 'event_select') {
          const options = (Array.isArray(raw.options) ? raw.options : []) as EventSelectOption[];
          const nested = expandedOpt[ev.eventId];
          const nestedSpec = nested?.event_input || nested?.input;
          const nestedKey = `${ev.eventId}::nested`;
          const nestedVal = inputs[nestedKey] || '';
          return (
            <div key={ev.eventId} className="flex w-full flex-col gap-1.5">
              {raw.label ? <span className="text-xs text-muted-foreground">{label}</span> : null}
              <div className="flex flex-wrap gap-1.5">
                {options.map((opt) => {
                  const optName = opt.event_name || eventName;
                  const optData = { ...(eventData || {}), ...(opt.event_data || {}), selected: opt.value };
                  const hasNested = Boolean(opt.event_input || opt.input);
                  const isSelected = activeMark === opt.value || nested?.value === opt.value;
                  return (
                    <Button
                      key={opt.value}
                      size="sm"
                      disabled={!ev.actionable || !ev.persisted || ev.status !== 'pending' || Boolean(pendingIds[ev.eventId])}
                      variant={isSelected ? 'secondary' : 'outline'}
                      onClick={() => {
                        if (hasNested) {
                          setExpandedOpt((prev) => ({ ...prev, [ev.eventId]: opt }));
                        } else {
                          setExpandedOpt((prev) => ({ ...prev, [ev.eventId]: null }));
                          fire(ev.eventId, optName, optData, opt.value, opt.value);
                        }
                      }}
                    >
                      {opt.label}
                    </Button>
                  );
                })}
              </div>
              {ev.status === 'pending' && nested && nestedSpec && (
                <form
                  className="flex w-full max-w-sm items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = nestedVal.trim();
                    if (!trimmed) return;
                    const optName = nestedSpec.event_name || nested.event_name || eventName;
                    const optData = {
                      ...(eventData || {}),
                      ...(nested.event_data || {}),
                      ...(nestedSpec.event_data || {}),
                      selected: nested.value,
                    };
                    fire(ev.eventId, optName, optData, trimmed, nested.value);
                    setInputs((prev) => ({ ...prev, [nestedKey]: '' }));
                    setExpandedOpt((prev) => ({ ...prev, [ev.eventId]: null }));
                  }}
                >
                  <Input
                    value={nestedVal}
                    onChange={(e) => setInputs((prev) => ({ ...prev, [nestedKey]: e.target.value }))}
                    placeholder={String(nestedSpec.placeholder || '请填写补充说明')}
                    className="h-8 text-xs"
                  />
                  <Button type="submit" size="sm" variant="primary" disabled={!nestedVal.trim() || !ev.actionable || !ev.persisted || Boolean(pendingIds[ev.eventId])}>
                    {String(nestedSpec.submitLabel || '提交')}
                  </Button>
                </form>
              )}
            </div>
          );
        }

        return null;
      })}
    </div>
  );
}

export default CallbackEvents;
