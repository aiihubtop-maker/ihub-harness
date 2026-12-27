import { useCallback, useRef, useState } from 'react';
import { newId } from '@/lib/api/client';
import type { Approval } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface ApprovalCardProps {
  approval: Approval;
  sessionId?: string;
  onApprove: (payload: { approvalId: string; argsHash: string; idempotencyKey: string }) => Promise<unknown>;
  onReject: (payload: { approvalId: string; argsHash: string; idempotencyKey: string }) => Promise<unknown>;
}

/**
 * 审批卡片。
 *
 * 仅当 DM 落库确认（persisted/actionable）后才可点击；
 * 点击统一走 kind=action approve/reject，必须携带 args_hash；
 * 服务端确认前绝不显示成功。
 */
export function ApprovalCard({ approval, onApprove, onReject }: ApprovalCardProps) {
  const [state, setState] = useState<Approval['state']>(
    approval?.state || (approval?.actionable ? 'pending' : 'waiting_confirm'),
  );
  const [error, setError] = useState('');
  // 幂等键在卡片生命周期内稳定：重试同一操作不会产生重复写。
  const idemRef = useRef<{ approve: string; reject: string }>({ approve: newId(), reject: newId() });
  const inFlightRef = useRef(false);

  if (!approval) return null;

  const approvalId = approval.approvalId;
  const argsHash = approval.argsHash || '';
  const actionable = Boolean(approval.actionable ?? approval.persisted) && state !== 'waiting_confirm';
  const isFinal = ['approved', 'rejected', 'failed', 'expired'].includes(state);
  const disabled = !actionable || state === 'submitting' || isFinal;

  const handle = useCallback(async (type: 'approve' | 'reject') => {
    if (disabled || inFlightRef.current) return;
    if (type === 'approve' && !argsHash) {
      setError('缺少 args_hash，拒绝绕过审批校验');
      return;
    }
    inFlightRef.current = true;
    setError('');
    setState('submitting');
    try {
      const fn = type === 'approve' ? onApprove : onReject;
      if (!fn) throw new Error('审批处理器未就绪');
      await fn({ approvalId, argsHash, idempotencyKey: idemRef.current[type] });
      // 仅在服务端确认后更新展示状态
      setState(type === 'approve' ? 'approved' : 'rejected');
    } catch (err) {
      setState('pending');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
    }
  }, [approvalId, argsHash, disabled, onApprove, onReject]);

  return (
    <div
      data-approval-id={approvalId}
      className={cn(
        'rounded-xl border bg-card p-4 text-card-foreground shadow-sm transition-colors',
        actionable ? 'border-primary/40' : 'border-border opacity-80',
      )}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="text-sm font-semibold">需要你的审批</span>
        {!actionable && (
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">待落库确认</span>
        )}
      </div>

      <dl className="space-y-1 text-xs text-muted-foreground">
        <div className="flex gap-2">
          <dt className="shrink-0">操作</dt>
          <dd className="min-w-0 break-words text-foreground">
            {approval.toolOrIntent || approvalId}
          </dd>
        </div>
        {approval.actionSnapshot?.target ? (
          <div className="flex gap-2">
            <dt className="shrink-0">目标</dt>
            <dd className="min-w-0 break-words text-foreground">
              {String(approval.actionSnapshot.target)}
              {approval.actionSnapshot.intent ? ` / ${String(approval.actionSnapshot.intent)}` : ''}
            </dd>
          </div>
        ) : null}
        {argsHash ? (
          <div className="flex gap-2">
            <dt className="shrink-0">参数指纹</dt>
            <dd className="min-w-0 break-all font-mono text-[11px]">{argsHash}</dd>
          </div>
        ) : null}
      </dl>

      {state === 'waiting_confirm' && (
        <p data-testid="approval-waiting" className="mt-3 text-xs text-muted-foreground">
          等待会话落库确认后可操作…
        </p>
      )}
      {state === 'submitting' && <p className="mt-3 text-xs text-muted-foreground">正在提交，等待服务端确认…</p>}
      {state === 'approved' && <p className="mt-3 text-xs text-success">已批准（服务端已确认）</p>}
      {state === 'rejected' && <p className="mt-3 text-xs text-warning">已拒绝（服务端已确认）</p>}
      {error && <p className="mt-3 text-xs text-destructive">{error}</p>}

      {!isFinal && (
        <div className="mt-3 flex gap-2">
          <Button size="sm" variant="primary" disabled={disabled} onClick={() => handle('approve')}>
            批准
          </Button>
          <Button size="sm" variant="destructive" disabled={disabled} onClick={() => handle('reject')}>
            拒绝
          </Button>
        </div>
      )}
    </div>
  );
}

export default ApprovalCard;
