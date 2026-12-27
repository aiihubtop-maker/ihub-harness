import { Check, ChevronRight, CircleAlert, Loader2, Wrench } from 'lucide-react';
import type { ToolStep } from '@/lib/types';

const labels = { started: '执行中', completed: '已完成', failed: '失败', interrupted: '已中断' };

export function ToolTimeline({ steps, streaming }: { steps?: ToolStep[]; streaming?: boolean }) {
  if (!steps?.length) return null;
  const running = streaming && steps.some((step) => step.status === 'started');
  const failed = steps.filter((step) => step.status === 'failed').length;
  return (
    <details className="group/trace min-w-0 text-xs text-muted-foreground">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 py-1 hover:text-foreground">
        {running ? <Loader2 className="size-3.5 animate-spin" /> : <Wrench className="size-3.5" />}
        {running ? '正在执行工具' : '工具调用'} · {steps.length} 次
        {failed > 0 && <span className="text-destructive">{failed} 次失败</span>}
        <ChevronRight className="size-3.5 transition-transform group-open/trace:rotate-90" />
      </summary>
      <ol className="ml-1.5 mt-1 space-y-2 border-l border-border py-1 pl-4">
        {steps.map((step, index) => {
          const status = step.status === 'started' && !streaming ? 'interrupted' : step.status;
          return (
            <li key={index} className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {status === 'completed' ? <Check className="size-3.5 text-emerald-500" /> :
                  status === 'started' ? <Loader2 className="size-3.5 animate-spin" /> :
                    <CircleAlert className="size-3.5 text-destructive" />}
                <code className="break-all text-foreground">{step.name === 'web_search' ? '联网搜索' : step.name}</code>
                <span>{labels[status]}</span>
                {step.durationMs !== undefined && <span className="tabular-nums">{step.durationMs} ms</span>}
              </div>
              {step.resultBytes !== undefined && (
                <div className="ml-5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                  <code className="block break-all pb-1 text-foreground">
                    {step.name}({step.parameters?.map((key) => `${key}=•••`).join(', ') ?? '…'})
                  </code>
                  {step.resultCount !== undefined ? `返回 ${step.resultCount} 条结果 · ` : '返回内容 · '}
                  {step.resultBytes.toLocaleString()} 字节
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
