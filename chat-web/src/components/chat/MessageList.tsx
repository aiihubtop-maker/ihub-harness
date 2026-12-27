import { ToolTimeline } from './ToolTimeline';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Loader2, RotateCcw, Square } from 'lucide-react';
import type { ChatMessage, ClientEventState, Scope } from '@/lib/types';
import type { ChatClientLike } from '@/lib/interaction/events';
import { resolveMessageTimings } from '@/lib/messages';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { formatUserError } from '@/lib/errors';
import ApprovalCard from '@/components/cards/ApprovalCard';
import ClarificationCard from '@/components/cards/ClarificationCard';
import InteractionCard from '@/components/cards/InteractionCard';
import CallbackEvents, { isCallbackEvent, isInlineCallbackEvent, type CallbackPayload } from '@/components/cards/CallbackEvents';

/**
 * Markdown 渲染器（懒加载）。
 *
 * react-markdown/remark/shiki 体积较大，只有真正出现助手消息时才需要，
 * 懒加载可将其完全移出首屏包。
 */
const Markdown = lazy(() => import('@/components/chat/Markdown'));

export interface MessageListProps {
  messages: ChatMessage[];
  currentSessionId: string;
  client: ChatClientLike;
  scope: Scope;
  pendingStates: Record<string, string>;
  onApprove: (approvalId: string, argsHash: string, idempotencyKey: string) => Promise<unknown>;
  onReject: (approvalId: string, argsHash: string, idempotencyKey: string) => Promise<unknown>;
  onClarificationAction: (type: string, askId: string, payload: Record<string, unknown>) => Promise<unknown>;
  onClientEventState: (s: { eventId: string; state: ClientEventState }) => void;
  onRefresh: () => void;
  onCancel: (runId: string) => void;
  onRegenerate: (replyToMessageId: string) => void;
  onCallbackEvent?: (messageId: string, runId: string, payload: CallbackPayload) => Promise<unknown> | void;
  /** 回调事件上报失败时的提示通道（点赞/点踩等）。 */
  onCallbackError?: (err: unknown) => void;
  onRetryPending: () => void;
  /** 是否显示变更记录等内部调试元信息（设置里开启，默认关闭）。 */
  showDebugInfo?: boolean;
  /** 是否还有更早的历史消息可向上翻页加载。 */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}

/** 消息列表：气泡、Markdown 正文，以及审批/追问/前端事件卡片。 */
export function MessageList({
  messages, currentSessionId, client, scope, pendingStates,
  onApprove, onReject, onClarificationAction, onClientEventState,
  onRefresh, onCancel, onRegenerate, onCallbackEvent, onRetryPending,
  showDebugInfo = false,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onCallbackError,
}: MessageListProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastCountRef = useRef(0);
  const lastSessionRef = useRef(currentSessionId);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const isNearBottom = (el: HTMLDivElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= 80;

  const scrollToBottom = useCallback((smooth = false) => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const near = isNearBottom(el);
    stickToBottomRef.current = near;
    setShowScrollBottom(!near);
  }, []);

  // 切换会话或新增消息（含用户发送）时强制滚到底部
  useEffect(() => {
    const sessionChanged = currentSessionId !== lastSessionRef.current;
    const countChanged = messages.length !== lastCountRef.current;
    lastSessionRef.current = currentSessionId;
    lastCountRef.current = messages.length;
    if (sessionChanged || countChanged) {
      if (sessionChanged || stickToBottomRef.current || messages[messages.length - 1]?.role === 'user') {
        requestAnimationFrame(() => scrollToBottom(false));
      } else {
        setShowScrollBottom(true);
      }
    }
  }, [currentSessionId, messages, scrollToBottom]);

  // 监听内容高度变化（流式输出增量、Markdown 懒加载、卡片展开）：若用户在底部则自动跟随
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const el = containerRef.current;
      if (!el) return;
      if (stickToBottomRef.current) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
      } else if (!isNearBottom(el)) {
        setShowScrollBottom(true);
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [currentSessionId]);

  // 耗时口径：优先本地实测，缺失时回退消息 created_at 差值
  // 必须放在下方早返回之前：Hook 调用顺序不能随渲染分支变化
  const timings = useMemo(() => resolveMessageTimings(messages), [messages]);

  if (!currentSessionId) {
    return (
      // 空会话：与下方居中的输入框作为一个整体垂直居中（mt-auto / mb-auto 吸收剩余空间）
      <div className="mt-auto mb-2 flex items-center justify-center">
        <div className="max-w-md text-center">
          <h2 className="mb-2 text-lg font-semibold">开始新对话</h2>
          <p className="text-sm leading-relaxed text-balance text-muted-foreground">
            支持同步直回、流式回复与后台任务；审批、追问与前端交互均通过结构化动作完成。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={containerRef} onScroll={handleScroll} className="ihub-messages ihub-scroll-thin">
        <div ref={innerRef} className="ihub-messages__inner">
        {hasMore && onLoadMore && (
          <div className="flex justify-center py-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={() => {
                const el = containerRef.current;
                const prevHeight = el?.scrollHeight ?? 0;
                const prevTop = el?.scrollTop ?? 0;
                Promise.resolve(onLoadMore()).finally(() => {
                  requestAnimationFrame(() => {
                    if (!el) return;
                    const delta = el.scrollHeight - prevHeight;
                    if (delta > 0) el.scrollTop = prevTop + delta;
                  });
                });
              }}
              className="rounded-full text-xs text-muted-foreground"
            >
              {loadingMore ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  正在加载更早消息…
                </>
              ) : (
                '加载更早消息'
              )}
            </Button>
          </div>
        )}
        {messages.map((msg) => {
          if (msg.kind === 'compact_summary') {
            return (
              <details
                key={msg.id}
                data-message-id={msg.id}
                className="mx-auto my-2 w-full max-w-xl rounded-xl border border-dashed border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
              >
                <summary className="cursor-pointer list-none text-center font-medium select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                  已压缩较早对话上下文（点击展开摘要）
                </summary>
                <div className="mt-2 whitespace-pre-wrap border-t border-border/60 pt-2 text-left leading-relaxed text-foreground/85">
                  {msg.content}
                </div>
              </details>
            );
          }
          const isAssistant = msg.role === 'assistant';
          const approval = msg.approval;
          const clarification = msg.clarification;
          const events = msg.events || [];
          const timing = timings.get(msg.id);

          return (
            <div
              key={msg.id}
              data-message-id={msg.id}
              className="ihub-message-enter flex w-full flex-col gap-2"
            >
              <div
                className={cn(
                  'flex max-w-[86%] flex-col gap-2 rounded-2xl px-4 py-2.5 text-sm',
                  isAssistant
                    ? 'self-start rounded-tl-md border border-border bg-chat-assistant-bubble text-foreground'
                    : 'self-end rounded-tr-md bg-chat-user-bubble text-foreground',
                )}
              >
                {msg.replyToMessageId && (
                  <div className="text-[11px] text-muted-foreground">
                    回复消息 {String(msg.replyToMessageId).slice(0, 12)}…
                  </div>
                )}

                {isAssistant && <ToolTimeline steps={msg.toolSteps} streaming={msg.streaming} />}

                {msg.content ? (
                  <div className={cn(isAssistant ? 'text-foreground' : 'whitespace-pre-wrap')}>
                    {isAssistant ? (
                      <Suspense fallback={<div className="whitespace-pre-wrap text-sm leading-7">{msg.content}</div>}>
                        <Markdown content={msg.content} />
                      </Suspense>
                    ) : (
                      msg.content
                    )}
                    {msg.streaming && <span className="ihub-cursor" aria-hidden />}
                  </div>
                ) : null}

                {msg.streaming && !msg.content && (() => {
                  const steps = msg.toolSteps || [];
                  const hasRunningTool = steps.some((s) => s.status === 'started');
                  const statusText = hasRunningTool
                    ? '工具执行中…'
                    : steps.length > 0
                      ? '大模型处理中…'
                      : '大模型思考中…';
                  return (
                    <div className="flex items-center gap-1 py-1 text-muted-foreground">
                      <span className="ihub-typing-dot" />
                      <span className="ihub-typing-dot" />
                      <span className="ihub-typing-dot" />
                      <span className="ml-1 text-xs">{statusText}</span>
                    </div>
                  );
                })()}

                {msg.error && (
                  <div className="text-xs text-destructive" title={msg.error}>
                    {formatUserError(msg.error)}
                  </div>
                )}

                {isAssistant && !msg.streaming && !msg.content && !msg.error && !msg.approval && !msg.clarification && (msg.events || []).length === 0 && (
                  <div className="text-xs text-muted-foreground">
                    {msg.status === 'timeout'
                      ? '执行超时，请稍后重试。'
                      : msg.status === 'failed' || msg.status === 'error'
                        ? '执行失败，请稍后重试。'
                        : '（无返回内容）'}
                  </div>
                )}

                {isAssistant && showDebugInfo && (msg.changeRecords || []).length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {(msg.changeRecords || []).map((c, i) => (
                      <span key={i} className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                        变更：{String(c.type)}
                        {c.status ? ` (${String(c.status)})` : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {isAssistant && approval && (
                <div className="w-full max-w-[86%]">
                  <ApprovalCard
                    key={`${approval.approvalId}-${approval.state}-${approval.actionable}`}
                    approval={approval}
                    sessionId={currentSessionId}
                    onApprove={(p) => onApprove(p.approvalId, p.argsHash, p.idempotencyKey)}
                    onReject={(p) => onReject(p.approvalId, p.argsHash, p.idempotencyKey)}
                  />
                </div>
              )}

              {isAssistant && clarification && (
                <div className="w-full max-w-[86%]">
                  <ClarificationCard
                    key={`${clarification.askId}-${clarification.state}`}
                    clarification={clarification}
                    onOption={({ askId, payload }) => onClarificationAction('select_option', askId, payload)}
                    onForm={({ askId, payload }) => onClarificationAction('submit_form', askId, payload)}
                  />
                </div>
              )}

              {isAssistant && events.filter((ev) => !isCallbackEvent(ev)).map((ev) => (
                <div key={`${ev.eventId}-${ev.status}`} className="w-full max-w-[86%]">
                  <InteractionCard
                    event={ev}
                    sessionId={currentSessionId}
                    client={client}
                    scope={scope}
                    pendingState={pendingStates?.[ev.eventId]}
                    historical={msg.historical}
                    onState={onClientEventState}
                    onRefresh={onRefresh}
                    onRetryPending={onRetryPending}
                  />
                </div>
              ))}

              {isAssistant && !msg.streaming && onCallbackEvent && events.some((ev) => isCallbackEvent(ev) && !isInlineCallbackEvent(ev)) && (
                <div className="w-full max-w-[86%]">
                  <CallbackEvents
                    events={events.filter((ev) => isCallbackEvent(ev) && !isInlineCallbackEvent(ev))}
                    historical={msg.historical}
                    onCallback={(payload) => onCallbackEvent(msg.id, msg.runId, payload)}
                    onError={onCallbackError}
                  />
                </div>
              )}

              {isAssistant && (msg.runId || msg.content || timing?.firstTokenMs !== undefined || timing?.durationMs !== undefined || msg.usage) && (
                <div className="flex flex-wrap items-center gap-1 self-start">
                  {msg.streaming && msg.runId && (
                    <Button size="sm" variant="ghost" onClick={() => onCancel(msg.runId)}>
                      <Square /> 停止
                    </Button>
                  )}
                  {!msg.streaming && msg.runId && (
                    <Button size="sm" variant="ghost" onClick={() => onRegenerate(msg.id)}>
                      <RotateCcw /> 重新生成
                    </Button>
                  )}
                  {!msg.streaming && onCallbackEvent && events.some(isInlineCallbackEvent) && (
                    <CallbackEvents
                      events={events.filter(isInlineCallbackEvent)}
                      historical={msg.historical}
                      onCallback={(payload) => onCallbackEvent(msg.id, msg.runId, payload)}
                      onError={onCallbackError}
                    />
                  )}
                  {(timing?.firstTokenMs !== undefined || timing?.durationMs !== undefined || msg.usage) && (() => {
                    const u = msg.usage;
                    const genMs = u?.durationMs !== undefined && u?.ttftMs !== undefined && u.durationMs > u.ttftMs
                      ? u.durationMs - u.ttftMs
                      : u?.durationMs;
                    const tokPerSec = u?.outputTokens && genMs && genMs > 0
                      ? u.outputTokens / Math.max(0.05, genMs / 1000)
                      : undefined;
                    const cacheRate = u?.inputTokens && u.inputTokens > 0 && u.cachedTokens !== undefined && u.cachedTokens > 0
                      ? Math.min(100, (u.cachedTokens / u.inputTokens) * 100)
                      : undefined;
                    return (
                      <span className="ml-1 inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                        {u?.ttftMs !== undefined && (
                          <span title="模型侧首字延迟（agent-platform 实测）">
                            TTFT {Math.round(u.ttftMs)} ms
                          </span>
                        )}
                        {timing?.firstTokenMs !== undefined && (
                          <span title={timing.firstTokenEstimated
                            ? '按消息落库时刻差推算的整体耗时（非首字实测）'
                            : '前端端到端首字响应耗时（含网络与链路开销）'}>
                            响应 {Math.round(timing.firstTokenMs)} ms
                          </span>
                        )}
                        {timing?.durationMs !== undefined && (
                          <span title={timing.durationEstimated
                            ? '按消息落库时刻差推算的整体耗时'
                            : '前端端到端完成耗时'}>
                            完成 {Math.round(timing.durationMs)} ms
                          </span>
                        )}
                        {tokPerSec !== undefined && (
                          <span title="输出生成速度">{tokPerSec.toFixed(1)} tok/s</span>
                        )}
                        {(u?.inputTokens !== undefined || u?.outputTokens !== undefined) && (
                          <span title={`输入 ${u.inputTokens ?? 0} / 输出 ${u.outputTokens ?? 0} Tokens`}>
                            {u.inputTokens ?? 0}/{u.outputTokens ?? 0} tok
                          </span>
                        )}
                        {cacheRate !== undefined && (
                          <span title={`缓存命中 ${u?.cachedTokens ?? 0} / ${u?.inputTokens ?? 0} 输入 Tokens`}>
                            缓存 {cacheRate.toFixed(0)}%
                          </span>
                        )}
                      </span>
                    );
                  })()}
                </div>
              )}
            </div>
          );
        })}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom(true)}
          aria-label="回到底部"
          title="回到底部"
          className="absolute bottom-4 left-1/2 z-20 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-background/95 text-foreground shadow-md backdrop-blur transition-all hover:scale-105 hover:bg-muted active:scale-95"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

export default MessageList;
