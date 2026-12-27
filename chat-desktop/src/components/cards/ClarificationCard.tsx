import { useCallback, useRef, useState } from 'react';
import type { Clarification } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/**
 * 缺参追问表单。
 *
 * 结构化回答按 ask_id 精确回传（select_option / submit_form），
 * DM 将 action.payload 顶层键直接写入 decision.Slots，因此不能包一层 slots。
 */
export interface ClarificationCardProps {
  clarification: Clarification;
  onOption: (payload: { askId: string; payload: Record<string, unknown> }) => Promise<unknown> | void;
  onForm: (payload: { askId: string; payload: Record<string, unknown> }) => Promise<unknown> | void;
}

type ClarificationState = Clarification['state'] | 'error';

export function ClarificationCard({ clarification, onOption, onForm }: ClarificationCardProps) {
  const [state, setState] = useState<ClarificationState>(clarification?.state || 'pending');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const inFlightRef = useRef(false);

  const askId = clarification?.askId;
  const missing = clarification?.missingSlots || [];
  const options = clarification?.options || [];
  const actionable = clarification?.actionable ?? clarification?.persisted ?? true;
  const disabled = !actionable || !askId || state === 'submitting' || state === 'answered' || state === 'superseded';

  const runSubmit = useCallback(async (fn: () => Promise<unknown> | void) => {
    if (disabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setError('');
    setState('submitting');
    try {
      await fn();
      setState('answered');
    } catch (err) {
      setState('pending');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
    }
  }, [disabled]);

  if (!askId) return null;

  // 确认类追问直接展示「确认 / 取消」按钮（不下发输入卡片），用户也可直接发文字“是/对/取消”
  if (clarification?.kind === 'confirmation' && missing.length === 0 && options.length === 0) {
    return (
      <div data-ask-id={askId} className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            disabled={disabled}
            onClick={() => void runSubmit(async () => {
              if (onOption) await onOption({ askId, payload: { confirmed: true } });
              else if (onForm) await onForm({ askId, payload: { confirmed: true } });
            })}
          >
            确认
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void runSubmit(async () => {
              if (onOption) await onOption({ askId, payload: { confirmed: false } });
              else if (onForm) await onForm({ askId, payload: { confirmed: false } });
            })}
          >
            取消
          </Button>
        </div>
        {state === 'answered' && <p className="text-xs text-success">已确认（以服务端最新状态为准）</p>}
        {state === 'superseded' && <p className="text-xs text-muted-foreground">已处理</p>}
        {state === 'submitting' && <p className="text-xs text-muted-foreground">提交中…</p>}
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    );
  }

  return (
    <div data-ask-id={askId} className="rounded-xl border border-border bg-card p-4 text-card-foreground shadow-sm">
      <div className="mb-2 text-sm font-semibold">需要补充信息</div>
      {clarification?.prompt && (
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{clarification.prompt}</p>
      )}

      {missing.length > 0 && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void runSubmit(async () => {
              if (onForm) await onForm({ askId, payload: { ...values } });
              else if (onOption) await onOption({ askId, payload: { ...values } });
            });
          }}
        >
          {missing.map((slot) => (
            <label key={slot} className="block space-y-1">
              <span className="text-xs text-muted-foreground">{clarification?.labels?.[slot] || slot}</span>
              <Input
                value={values[slot] || ''}
                disabled={disabled}
                onChange={(e) => setValues((v) => ({ ...v, [slot]: e.target.value }))}
                placeholder="请填写后提交"
              />
            </label>
          ))}
          <Button type="submit" size="sm" variant="primary" disabled={disabled}>
            提交表单
          </Button>
        </form>
      )}

      {missing.length === 0 && options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {options.map((opt) => {
            const value = typeof opt === 'string' ? opt : opt.value ?? opt.label ?? '';
            const label = typeof opt === 'string' ? opt : opt.label ?? opt.value ?? '';
            return (
              <Button
                key={String(value)}
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => void runSubmit(async () => {
                  if (onOption) await onOption({ askId, payload: { [missing[0] || 'option']: value } });
                })}
              >
                {label}
              </Button>
            );
          })}
        </div>
      )}

      {missing.length === 0 && options.length === 0 && (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim()) return;
            void runSubmit(async () => {
              if (onForm) await onForm({ askId, payload: { answer: text.trim() } });
              else if (onOption) await onOption({ askId, payload: { answer: text.trim() } });
            });
          }}
        >
          <Input
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            placeholder="输入补充内容"
          />
          <Button type="submit" size="sm" variant="primary" disabled={disabled || !text.trim()}>
            提交
          </Button>
        </form>
      )}

      {state === 'answered' && <p className="mt-3 text-xs text-success">已提交（以服务端最新状态为准）</p>}
      {state === 'submitting' && <p className="mt-3 text-xs text-muted-foreground">提交中…</p>}
      {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
      <p className="mt-3 text-[11px] text-muted-foreground">也可以直接在输入框回复补充内容</p>
    </div>
  );
}

export default ClarificationCard;
