import { useCallback, useRef, useState } from 'react';
import { reconcilePendingResults, runClientEvent, type ChatClientLike } from '@/lib/interaction/events';
import type { ClientEventState, InteractiveEvent, Scope } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const STATUS_TEXT: Record<string, string> = {
  pending: '待执行',
  processing: '处理中',
  claiming: '认领中',
  executing: '执行中',
  reporting: '回传中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
  expired: '已过期',
  claimed_elsewhere: '已被其他端处理',
  pending_retry: '待补报回执',
};

export interface InteractionCardProps {
  event: InteractiveEvent;
  sessionId: string;
  client: ChatClientLike;
  scope: Scope;
  pendingState?: string;
  historical?: boolean;
  onState?: (report: { eventId: string; state: ClientEventState }) => void;
  onRefresh?: () => void;
  onRetryPending?: () => void;
}

/**
 * 前端业务事件卡片。
 *
 * 独立事件不阻塞会话，阻塞事件回传结果后由 DM 恢复一次；
 * 历史回放按服务端最新状态展示，绝不自动执行；
 * 点击先 client_execute 原子认领，获准后才执行并 client_result 回传。
 */
export function InteractionCard({
  event, sessionId, client, scope, pendingState, historical = false, onState, onRefresh, onRetryPending,
}: InteractionCardProps) {
  const [localState, setLocalState] = useState<string | null>(null);
  const [error, setError] = useState('');
  const eventId = event?.eventId;
  const status = localState || pendingState || event?.status || 'pending';
  const persisted = event?.persisted ?? event?.actionable ?? !historical;
  const payload = event?.payload || {};
  const blocking = Boolean(event?.blocking ?? payload?.blocking);
  const busy = ['claiming', 'executing', 'reporting', 'submitting', 'processing'].includes(status);
  const done = ['succeeded', 'failed', 'canceled', 'expired', 'claimed_elsewhere'].includes(status);
  const pendingRetry = status === 'pending_retry';
  const inFlightRef = useRef(false);

  const handleClick = useCallback(async () => {
    if (!client || !eventId || busy || done || pendingRetry || !persisted || inFlightRef.current) return;
    inFlightRef.current = true;
    setError('');
    let result;
    try {
      result = await runClientEvent(client, {
        scope,
        sessionId,
        eventId,
        executeCallback: async () => {
          const type = payload?.type || event?.type || 'confirm';
          // 业务执行：仅用户点击后执行，结果经 client_result 回传；不在此处直接改服务端状态
          if (type === 'copy' && payload?.text && typeof navigator !== 'undefined' && navigator.clipboard) {
            await navigator.clipboard.writeText(String(payload.text));
            return { copied: true, text: payload.text };
          }
          if (type === 'confirm') {
            return { confirmed: true, event_id: eventId };
          }
          return { ok: true, event_id: eventId, result: payload?.default_result ?? null, executed_at: Date.now() };
        },
        onState: (s) => {
          setLocalState(s.state);
          onState?.({ eventId: s.eventId, state: s.state });
          if (s.state === 'pending_retry') setError(s.error || '回执上报失败，已保存待补报');
          if (s.state === 'claimed_elsewhere') setError('该事件已被其他端认领或已处理，已刷新最新状态');
          if (s.state === 'claim_failed') setError(s.error || '认领失败');
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      inFlightRef.current = false;
    }
    if (result?.state === 'succeeded' || result?.state === 'claimed_elsewhere') {
      onRefresh?.();
    }
  }, [busy, client, done, eventId, event?.type, onRefresh, onState, payload, pendingRetry, persisted, scope, sessionId]);

  const handleRetryPending = useCallback(async () => {
    setError('');
    try {
      await reconcilePendingResults(client, {
        scope,
        sessionId,
        onState: (s) => {
          onState?.({ eventId: s.eventId, state: s.state });
          if (s.eventId === eventId) setLocalState(s.state);
        },
      });
      onRetryPending?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, eventId, onRetryPending, onState, scope, sessionId]);

  if (!eventId) return null;
  if (eventId.startsWith('desktop_')) {
    return <div className="rounded-xl border p-3 text-sm">桌面工具 · {String(payload.name || event.title)} · {STATUS_TEXT[status] || status}
      {!done && <p className="text-xs text-muted-foreground">请在发起请求的桌面端处理</p>}
    </div>;
  }

  return (
    <div
      data-event-id={eventId}
      className={cn(
        'rounded-xl border bg-card p-4 text-card-foreground shadow-sm',
        blocking ? 'border-warning/50' : 'border-border',
      )}
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{String(payload?.title || event?.title || event?.type || `前端事件 ${eventId}`)}</span>        {blocking && (
          <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs text-warning">阻塞任务</span>
        )}
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
          {STATUS_TEXT[status] || status}
        </span>
      </div>

      {Boolean(payload?.description) && (
        <p className="mb-2 text-xs leading-relaxed text-muted-foreground">{String(payload.description)}</p>
      )}
      {event?.result !== undefined && (
        <p className="mb-2 break-all font-mono text-[11px] text-muted-foreground">
          结果：{JSON.stringify(event.result)}
        </p>
      )}

      {error && <p className="mb-2 text-xs text-destructive">{error}</p>}
      {pendingRetry && (
        <p className="mb-2 text-[11px] text-muted-foreground">
          执行已完成，仅剩回执未上报；请点击「核对并补报回执」，不会重复执行。
        </p>
      )}

      {pendingRetry ? (
        <Button size="sm" variant="outline" onClick={() => void handleRetryPending()}>
          核对并补报回执
        </Button>
      ) : !done ? (
        <Button size="sm" variant="primary" disabled={busy || !persisted || !client} onClick={() => void handleClick()}>
          {busy ? '处理中…' : persisted ? String(payload?.action_label || '执行') : '等待落库确认…'}
        </Button>
      ) : status === 'succeeded' ? (
        <p className="text-xs text-success">已回传结果</p>
      ) : null}
    </div>
  );
}

export default InteractionCard;
