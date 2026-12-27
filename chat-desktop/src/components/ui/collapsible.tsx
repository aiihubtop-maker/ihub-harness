/** 折叠面板：沿用原生 details/summary 的键盘与无障碍行为，去掉浏览器默认三角标并自绘箭头。 */
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

export interface CollapsibleProps {
  /** 展开态；不传则完全由用户点击切换。 */
  open?: boolean;
  defaultOpen?: boolean;
  trigger: ReactNode;
  className?: string;
  summaryClassName?: string;
  children: ReactNode;
}

export function Collapsible({
  open,
  defaultOpen,
  trigger,
  className,
  summaryClassName,
  children,
}: CollapsibleProps) {
  return (
    <details open={open ?? defaultOpen} className={cn('group/collapsible', className)}>
      <summary
        className={cn(
          'flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden',
          summaryClassName,
        )}
      >
        {trigger}
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-open/collapsible:rotate-90" />
      </summary>
      {children}
    </details>
  );
}
