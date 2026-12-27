import { useEffect, useRef } from 'react';
import type { ChatMessage } from '@/lib/types';
import { isDesktopHost, notifyDesktop } from '@/desktop/host';

interface Snapshot {
  key: string;
  streaming: boolean;
  failed: boolean;
  approvalId: string;
  askId: string;
}

function preview(text: string | undefined, max = 80): string {
  const flat = (text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function snapshotOf(m: ChatMessage): Snapshot {
  return {
    key: m.runId || m.id,
    streaming: m.streaming,
    failed: ['error', 'failed'].includes((m.status || '').toLowerCase()) || Boolean(m.error),
    approvalId: m.approval?.approvalId || '',
    askId: m.clarification?.askId || '',
  };
}

function notifyFor(m: ChatMessage, snap: Snapshot): void {
  if (snap.approvalId) {
    void notifyDesktop('需要审批', preview(m.approval?.toolOrIntent || m.content) || '有一条待确认的操作');
    return;
  }
  if (snap.askId) {
    void notifyDesktop('需要补充信息', preview(m.clarification?.prompt || m.content) || '助手正在等待你的补充');
    return;
  }
  if (snap.failed) {
    void notifyDesktop('执行失败', preview(m.error || m.content) || '本次执行未完成');
    return;
  }
  void notifyDesktop('回复已完成', preview(m.content) || '助手已返回结果');
}

/**
 * 桌面端系统通知：窗口不在前台时，提醒回复完成、待审批与待补充。
 *
 * 只跟踪本轮新产生的消息（historical 的历史回放一律不提醒，避免打开会话就刷屏）；
 * 首帧只记录快照，不补发通知。
 */
export function useDesktopNotifications(messages: ChatMessage[]): void {
  const prevRef = useRef<Snapshot[] | null>(null);

  useEffect(() => {
    if (!isDesktopHost()) return;
    const prev = prevRef.current;
    const next: Snapshot[] = [];

    for (const m of messages) {
      // 后台任务通知只更新会话内容，不转系统通知。
      if (m.role !== 'assistant' || m.historical || m.fromBackgroundNotify) continue;
      const snap = snapshotOf(m);
      next.push(snap);
      if (!prev) continue;

      const before = prev.find((p) => p.key === snap.key);
      if (!before) {
        // 新出现且已是终态（如同步直回、后台任务通知落库）：直接提醒一次
        if (!snap.streaming && (m.content || snap.approvalId || snap.askId || snap.failed)) notifyFor(m, snap);
        continue;
      }

      const settled = before.streaming && !snap.streaming;
      const approvalArrived = Boolean(snap.approvalId) && snap.approvalId !== before.approvalId;
      const clarificationArrived = Boolean(snap.askId) && snap.askId !== before.askId;
      if (settled || approvalArrived || clarificationArrived) notifyFor(m, snap);
    }

    prevRef.current = next;
  }, [messages]);
}
