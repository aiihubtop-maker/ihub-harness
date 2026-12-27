/** 只读勾选框：用于渲染 Markdown 任务列表等不可交互的内容。 */
import { Check } from 'lucide-react';
import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils';

export interface CheckboxProps extends ComponentProps<'span'> {
  checked?: boolean;
}

export function Checkbox({ checked = false, className, ...props }: CheckboxProps) {
  return (
    <span
      role="checkbox"
      aria-checked={checked}
      aria-readonly
      data-state={checked ? 'checked' : 'unchecked'}
      className={cn(
        'mr-2 inline-flex size-4 shrink-0 translate-y-0.5 items-center justify-center rounded border border-input bg-background',
        checked && 'border-primary bg-primary text-primary-foreground',
        className,
      )}
      {...props}
    >
      {checked && <Check className="size-3" />}
    </span>
  );
}
