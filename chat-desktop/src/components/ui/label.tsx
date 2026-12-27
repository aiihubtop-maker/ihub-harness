/** 表单标签：统一字号与必填星标，配合 htmlFor 关联控件。 */
import * as React from 'react';

import { cn } from '@/lib/utils';

export interface LabelProps extends React.ComponentProps<'label'> {
  /** 显示必填星标（仅视觉提示，校验仍在提交时进行）。 */
  required?: boolean;
}

const Label = React.forwardRef<HTMLLabelElement, LabelProps>(
  ({ className, required = false, children, ...props }, ref) => (
    <label
      ref={ref}
      className={cn('block text-xs font-medium text-foreground', className)}
      {...props}
    >
      {children}
      {required && (
        <span aria-hidden className="ml-0.5 text-destructive">
          *
        </span>
      )}
    </label>
  ),
);
Label.displayName = 'Label';

export { Label };
