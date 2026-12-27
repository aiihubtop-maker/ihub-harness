import { Check, ChevronRight, CircleAlert, Loader2, Wrench } from 'lucide-react';
import { useState, useSyncExternalStore, type SyntheticEvent } from 'react';
import { autoExecutionPhase, autoExecutionReason, subscribeAutoExecution } from '@/desktop/autoExecution';
import type { ToolDisplayStatus, ToolStep } from '@/lib/types';

export interface ToolTimelineProps {
  steps?: ToolStep[];
  streaming?: boolean;
  /** 仅调试时展示 revision / manifest_digest 等技术字段，默认关闭。 */
  showDebugInfo?: boolean;
  /** 完全访问模式下，实时工具调用的待审批状态展示为“自动批准中”。 */
  autoApprove?: boolean;
  /** 受控展开态；不传时由组件内部维护。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const TOOL_LABELS: Record<string, string> = {
  web_search: '联网搜索',
  list_directory: '列出目录',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  search_files: '搜索文件',
  search_content: '搜索内容',
  get_command_output: '查询命令输出',
  execute_command: '执行命令',
  run_command: '运行命令',
  stop_command: '终止命令',
  file_info: '文件信息',
  browser_open: '打开网页',
  browser_snapshot: '读取页面内容',
  browser_click: '点击元素',
  browser_type: '输入文本',
  browser_scroll: '滚动页面',
  browser_close: '关闭浏览器',
};

const DISPLAY_LABELS: Record<ToolDisplayStatus, string> = {
  pending: '待执行',
  pending_approval: '待审批',
  executing: '执行中',
  reporting: '回传中',
  pending_retry: '待补报回执',
  completed: '已完成',
  failed: '失败',
  unknown: '结果未知',
  canceled: '已取消',
  expired: '已过期',
  claimed_elsewhere: '其他端已处理',
  interrupted: '已中断',
};

function toolLabel(name: string): string {
  return TOOL_LABELS[name] || name;
}

function resolveStepStatus(step: ToolStep, streaming?: boolean): ToolDisplayStatus {
  if (step.resultUnknown) return 'unknown';
  if (step.displayStatus) return step.displayStatus;
  if (step.status === 'completed') return 'completed';
  if (step.status === 'failed') return 'failed';
  if (step.status === 'interrupted') return 'interrupted';
  return streaming ? 'executing' : 'interrupted';
}

const DISPLAY_RANK: Record<ToolDisplayStatus, number> = {
  pending: 0,
  pending_approval: 0,
  executing: 1,
  reporting: 2,
  pending_retry: 2,
  completed: 3,
  failed: 3,
  unknown: 3,
  canceled: 3,
  expired: 3,
  claimed_elsewhere: 3,
  interrupted: 3,
};

function mergeDuplicateStep(prev: ToolStep, next: ToolStep, status: ToolDisplayStatus): ToolStep {
  const base: Record<string, unknown> = { ...prev };
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined) base[key] = value;
  }
  base.displayStatus = status;
  base.resultUnknown = Boolean(prev.resultUnknown || next.resultUnknown || status === 'unknown');
  return base as unknown as ToolStep;
}

/**
 * 同一事件或同一实际操作（operationId）在时间线只计一次：
 * 执行、回传、恢复或重复通知产生多条记录时合并为一条并保留更高状态，
 * 成功或失败信息不会被较早状态覆盖。
 */
function dedupeSteps(steps: ToolStep[], streaming?: boolean): Array<{ step: ToolStep; status: ToolDisplayStatus }> {
  const out: Array<{ step: ToolStep; status: ToolDisplayStatus }> = [];
  const index = new Map<string, number>();
  for (const step of steps) {
    const status = resolveStepStatus(step, streaming);
    const key = step.eventId
      ? `event:${step.eventId}`
      : step.operationId ? `operation:${step.operationId}` : undefined;
    if (!key) {
      out.push({ step, status });
      continue;
    }
    const existing = index.get(key);
    if (existing === undefined) {
      index.set(key, out.length);
      out.push({ step, status });
      continue;
    }
    const prev = out[existing];
    const nextWins = DISPLAY_RANK[status] >= DISPLAY_RANK[prev.status];
    const merged = mergeDuplicateStep(
      nextWins ? prev.step : step,
      nextWins ? step : prev.step,
      nextWins ? status : prev.status,
    );
    out[existing] = { step: merged, status: nextWins ? status : prev.status };
  }
  return out;
}

function StepIcon({ status }: { status: ToolDisplayStatus }) {
  if (status === 'completed') return <Check className="size-3.5 text-emerald-500" />;
  if (status === 'executing' || status === 'reporting') {
    return <Loader2 className="size-3.5 animate-spin" />;
  }
  if (status === 'pending' || status === 'pending_approval' || status === 'pending_retry') {
    return <CircleAlert className="size-3.5 text-warning" />;
  }
  return <CircleAlert className="size-3.5 text-destructive" />;
}

/**
 * 工具时间线：一级折叠行只显示本轮工具调用次数，二级展开按实际执行顺序展示逐项明细。
 *
 * 执行中/回传中在折叠行仅用旋转图标表示进行中；失败、待审批、结果未知等状态与
 * revision、manifest_digest 等协议技术字段只在展开后的明细中展示。
 */
export function ToolTimeline({
  steps,
  streaming,
  showDebugInfo = false,
  autoApprove = false,
  open,
  onOpenChange,
}: ToolTimelineProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  // 订阅本机自动执行状态，让纯工具中间消息也能直接显示 blocked/skipped/claiming 等真实阶段与原因。
  useSyncExternalStore(
    subscribeAutoExecution,
    () => (steps || []).map((s) => (s.eventId ? `${s.eventId}:${autoExecutionPhase(s.eventId)}:${autoExecutionReason(s.eventId)}` : '')).join('|'),
    () => '',
  );
  if (!steps?.length) return null;

  const expanded = open ?? internalOpen;
  const items = dedupeSteps(steps, streaming);
  const busy = items.some((item) => item.status === 'executing' || item.status === 'reporting');
  const approvalLabel = autoApprove ? '自动批准中' : '待审批';

  const handleToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    const next = event.currentTarget.open;
    if (next === expanded) return;
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <details
      className="group/collapsible min-w-0 text-xs text-muted-foreground"
      open={expanded}
      onToggle={handleToggle}
    >
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 py-1 transition-colors hover:bg-muted/60 hover:text-foreground [&::-webkit-details-marker]:hidden">
        {busy ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : <Wrench className="size-3.5 shrink-0" />}
        <span className="tabular-nums">工具调用 · {items.length} 次</span>
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-open/collapsible:rotate-90" />
      </summary>

      <ol className="ml-1.5 mt-1 space-y-2 border-l border-border py-1 pl-4">
        {items.map(({ step, status }, index) => {
          const evId = step.eventId || '';
          const autoPhase = evId && (status === 'pending_approval' || status === 'pending')
            ? autoExecutionPhase(evId)
            : 'idle';
          const autoReason = evId && autoPhase !== 'idle' ? autoExecutionReason(evId) : '';
          let effectiveStatus: ToolDisplayStatus = status;
          let effectiveLabel = status === 'pending_approval' ? approvalLabel : DISPLAY_LABELS[status];
          let effectiveLabelClass = '';
          if (autoPhase === 'failed') {
            effectiveStatus = 'failed';
            effectiveLabel = '失败';
            effectiveLabelClass = 'text-destructive';
          } else if (autoPhase === 'blocked') {
            effectiveStatus = 'failed';
            effectiveLabel = '已阻止';
            effectiveLabelClass = 'text-destructive';
          } else if (autoPhase === 'skipped') {
            effectiveLabel = '待人工审批';
            effectiveLabelClass = 'text-warning';
          } else if (autoPhase === 'claiming') {
            effectiveLabel = '自动批准中';
          } else if (autoPhase === 'executing') {
            effectiveStatus = 'executing';
            effectiveLabel = '执行中';
          } else if (autoPhase === 'reporting') {
            effectiveStatus = 'reporting';
            effectiveLabel = '回传中';
          }
          const parameters = step.parameters ?? (step.args ? Object.keys(step.args).slice(0, 16) : undefined);
          const paramText = parameters?.length ? parameters.map((key) => `${key}=•••`).join(', ') : '…';
          const resultMeta = step.resultBytes !== undefined
            ? `${step.resultCount !== undefined ? `返回 ${step.resultCount} 条结果 · ` : '返回内容 · '}${step.resultBytes.toLocaleString()} 字节`
            : undefined;
          const debugText = showDebugInfo
            ? [
              step.revision ? `revision=${step.revision}` : '',
              step.manifestDigest ? `manifest_digest=${step.manifestDigest}` : '',
              step.permissionMode ? `permission_mode=${step.permissionMode}` : '',
              step.execution ? `execution=${step.execution}` : '',
              step.risk ? `risk=${step.risk}` : '',
              step.toolCallId ? `tool_call_id=${step.toolCallId}` : '',
              step.eventId ? `event_id=${step.eventId}` : '',
            ].filter(Boolean).join(' · ')
            : '';
          const unknownError = step.resultUnknown && step.error === '执行结果未知，请人工核对';
          const hasDetail = Boolean(
            parameters?.length
            || step.args
            || resultMeta
            || step.resultSummary
            || (step.error && !unknownError)
            || step.truncated
            || step.resultUnknown
            || status === 'pending_approval'
            || status === 'pending_retry'
            || debugText,
          );
          return (
            <li key={step.eventId || step.toolCallId || `${step.name}-${index}`} className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <StepIcon status={effectiveStatus} />
                <code className="break-all text-foreground">{toolLabel(step.name)}</code>
                {step.target && <span className="break-all">{step.target}</span>}
                <span className={effectiveLabelClass || undefined}>{effectiveLabel}</span>
                {step.durationMs !== undefined && <span className="tabular-nums">{step.durationMs} ms</span>}
              </div>
              {hasDetail && (
                <div className="ml-5 space-y-1 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                  <code className="block break-all text-foreground">
                    {toolLabel(step.name)}({paramText})
                  </code>
                  {resultMeta && <div>{resultMeta}</div>}
                  {step.resultSummary && (
                    <div className="ihub-scroll-thin max-h-48 overflow-auto whitespace-pre-wrap break-all text-foreground">
                      结果：{step.resultSummary}
                    </div>
                  )}
                  {step.error && !unknownError && (
                    <div className="break-all text-destructive">错误：{step.error}</div>
                  )}
                  {step.truncated && <div className="text-warning">结果已截断</div>}
                  {step.resultUnknown && (
                    <div className="text-destructive">执行结果未知，请人工核对；不会自动重试或重跑。</div>
                  )}
                  {status === 'pending_approval' && (() => {
                    if (autoPhase === 'blocked') {
                      return <div className="break-all text-destructive">自动执行已阻止：{autoReason || '未通过本机安全校验'}</div>;
                    }
                    if (autoPhase === 'skipped') {
                      return <div className="break-all text-warning">未自动执行：{autoReason || '需人工处理'}</div>;
                    }
                    if (autoPhase === 'failed') {
                      return <div className="break-all text-destructive">自动执行失败：{autoReason || '未知错误'}</div>;
                    }
                    if (autoPhase === 'claiming') {
                      return <div className="text-warning">正在向服务端申请自动批准…</div>;
                    }
                    if (autoPhase === 'executing') {
                      return <div className="text-warning">正在本机执行工具…</div>;
                    }
                    if (autoPhase === 'reporting') {
                      return <div className="text-warning">正在回传执行结果…</div>;
                    }
                    return (
                      <div className="text-warning">
                        {autoApprove ? '正在自动批准并执行' : '等待审批后执行'}
                      </div>
                    );
                  })()}
                  {status === 'pending_retry' && (
                    <div className="text-warning">执行已完成，回执待补报；不会重复执行。</div>
                  )}
                  {debugText && <div className="break-all text-muted-foreground">调试：{debugText}</div>}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
