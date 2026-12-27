import { device, eventRequiresApproval, executeDesktop } from '@/desktop/tools';
import { autoExecutionPhase, subscribeAutoExecution, type AutoExecutionPhase } from '@/desktop/autoExecution';
import { newId, assertOk } from '@/lib/api/client';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { getPendingResult, reconcilePendingResults, runClientEvent, type ChatClientLike } from '@/lib/interaction/events';
import type { ClientEventState, InteractiveEvent, Scope } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Collapsible } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';

const MODE_LABELS: Record<string, string> = {
  write_approval: '写入审批',
  auto_review: '自动审批',
  full_access: '完全访问',
};

function modeText(mode: string): string {
  if (!mode) return '';
  return `${MODE_LABELS[mode] || mode}（${mode}）`;
}

function isUnknownResult(result: unknown): boolean {
  return Boolean(result && typeof result === 'object' && (result as { unknown?: unknown }).unknown === true);
}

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

const PHASE_TEXT: Record<AutoExecutionPhase, string> = {
  idle: '等待调度',
  claiming: '认领中',
  executing: '执行中',
  reporting: '回传中',
  succeeded: '已完成',
  failed: '失败',
  blocked: '已阻止',
  skipped: '已跳过',
};

/** 按「忽略大小写与下划线」读取字段，兼容 snake_case / camelCase / PascalCase。 */
function looseField(record: Record<string, unknown> | undefined, name: string): unknown {
  if (!record) return undefined;
  const target = name.replace(/_/g, '').toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.replace(/_/g, '').toLowerCase() === target && value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

function looseString(record: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = looseField(record, name);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

const DESKTOP_MODES = new Set(['write_approval', 'auto_review', 'full_access']);

type DesktopRiskKey = 'read' | 'write' | 'execute';

/** 读取工具声明的风险：仅接受 read | write | execute，缺失或非法返回 undefined（v1/旧事件）。 */
function readDesktopRisk(event: InteractiveEvent, payload: Record<string, unknown>): DesktopRiskKey | undefined {
  const raw = event.risk !== undefined && event.risk !== null ? event.risk : looseField(payload, 'risk');
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return value === 'read' || value === 'write' || value === 'execute' ? value : undefined;
}

/** 读取冻结权限模式：只接受三种合法模式，缺失或非法返回空串（write/execute 按需人工批准处理）。 */
function readPermissionMode(payload: Record<string, unknown>): string {
  const raw = looseString(payload, 'permission_mode') || looseString(payload, 'mode') || '';
  const value = raw.trim().toLowerCase();
  return DESKTOP_MODES.has(value) ? value : '';
}

interface AIReviewView {
  decision: 'allow' | 'require_approval';
  reason?: string;
  model?: string;
}

/** 读取 AI 审核结论：字段缺失或取值非法一律视为 require_approval，绝不默认放行。 */
function readAIReview(event: InteractiveEvent, payload: Record<string, unknown>): AIReviewView | undefined {
  const raw = event.aiReview !== undefined ? event.aiReview : looseField(payload, 'ai_review');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const decision = (looseString(record, 'decision') || '').toLowerCase();
  return {
    decision: decision === 'allow' ? 'allow' : 'require_approval',
    reason: looseString(record, 'reason'),
    model: looseString(record, 'model'),
  };
}

function readArgs(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = payload.arguments ?? payload.args;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // 非法 JSON 参数按缺失处理，界面仍展示原始负载。
    }
  }
  return undefined;
}

function firstStringArg(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
      return value.join(', ');
    }
  }
  return undefined;
}

/**
 * 新策略人工审批详情：命令类展示解释器、完整命令、工作目录、超时与前后台方式；
 * 文件操作展示源、目标、覆盖或回收范围。仅依据已冻结参数展示，不改写参数。
 */
function V2ApprovalDetails({
  name, args, workspace,
}: {
  name: string;
  args?: Record<string, unknown>;
  workspace?: string;
}) {
  if (!args) return null;
  const command = typeof args.command === 'string' && args.command.trim() ? args.command : undefined;
  const patch = typeof args.patch === 'string' && args.patch.trim() ? args.patch : undefined;
  const source = firstStringArg(args, ['source', 'src', 'from', 'old_path', 'oldPath']);
  const destination = firstStringArg(args, ['destination', 'dest', 'to', 'new_path', 'newPath']);
  const target = destination || firstStringArg(args, ['target', 'path', 'file_path', 'filePath', 'file']);
  const workspaceArg = firstStringArg(args, ['cwd', 'workspace']) || workspace;
  const baseDir = firstStringArg(args, ['base_dir', 'baseDir']);
  const timeoutRaw = args.timeout_ms ?? args.timeoutMs;
  const timeoutNumber = typeof timeoutRaw === 'number'
    ? timeoutRaw
    : typeof timeoutRaw === 'string' && timeoutRaw.trim() !== '' ? Number(timeoutRaw) : NaN;
  const timeoutMs = Number.isFinite(timeoutNumber) && timeoutNumber >= 0 ? timeoutNumber : undefined;
  const background = typeof args.background === 'boolean' ? args.background : undefined;
  const shell = firstStringArg(args, ['shell', 'interpreter']);
  const interpreter = shell
    || (name === 'execute_powershell' ? 'Windows PowerShell' : name === 'execute_cmd' ? 'CMD' : undefined);
  const defaultTimeoutMs = name === 'execute_command'
    ? 120000
    : name === 'execute_powershell' || name === 'execute_cmd' ? 30000 : undefined;
  const defaultBackground = name === 'execute_command'
    ? true
    : name === 'execute_powershell' || name === 'execute_cmd' ? false : undefined;
  const timeoutText = timeoutMs !== undefined
    ? `${timeoutMs} ms`
    : defaultTimeoutMs !== undefined ? `${defaultTimeoutMs} ms（默认）` : '由工具默认决定';
  const backgroundText = background !== undefined
    ? (background ? '后台执行' : '前台执行')
    : defaultBackground !== undefined
      ? (defaultBackground ? '后台执行（默认）' : '前台执行（默认）')
      : '由工具默认决定';

  const rows: Array<{ label: string; value: string }> = [];
  if (command) {
    rows.push({ label: '解释器', value: interpreter || '未指定（由工具默认决定）' });
    rows.push({ label: '工作目录', value: workspaceArg || '未指定' });
    rows.push({ label: '超时', value: timeoutText });
    rows.push({ label: '前后台方式', value: backgroundText });
  } else {
    if (source) rows.push({ label: '源', value: source });
    if (target) rows.push({ label: '目标', value: target });
    if (baseDir) rows.push({ label: '工作目录', value: baseDir });
    if ('overwrite' in args) {
      rows.push({ label: '覆盖', value: args.overwrite === true ? '允许覆盖已有目标' : '不覆盖已有目标' });
    } else if (args.create_only === true || args.createOnly === true) {
      rows.push({ label: '覆盖', value: '仅新建，不覆盖已有目标' });
    }
    if (name === 'delete_file') {
      rows.push({
        label: '回收范围',
        value: args.recursive === true ? '递归回收目标及其子项（移至回收站）' : '仅回收目标自身（移至回收站）',
      });
    }
  }
  if (args.dry_run === true || args.dryRun === true) {
    rows.push({ label: '执行方式', value: '仅预览（dry_run），不产生实际变更' });
  }
  if (rows.length === 0 && !command && !patch) return null;

  return (
    <div className="mb-3 space-y-1.5 rounded-lg border border-border bg-muted/40 p-3 text-xs">
      {rows.map((row) => (
        <div key={row.label} className="flex gap-2">
          <span className="shrink-0 text-muted-foreground">{row.label}</span>
          <span className="min-w-0 break-all text-foreground">{row.value}</span>
        </div>
      ))}
      {command && (
        <div className="space-y-1">
          <div className="text-muted-foreground">完整命令</div>
          <pre className="ihub-scroll-thin max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-2 text-foreground">{command}</pre>
        </div>
      )}
      {patch && (
        <div className="space-y-1">
          <div className="text-muted-foreground">补丁内容</div>
          <pre className="ihub-scroll-thin max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-2 text-foreground">{patch}</pre>
        </div>
      )}
    </div>
  );
}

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
 * 点击先原子认领，获准后才执行并回传，approve 必须携带 args_hash。
 * 桌面工具事件不再依赖服务端动作字段：按事件声明的风险、冻结权限模式与 ai_review
 * 在本机判定展示三模式审批矩阵；旧策略/v1（无 risk）保持原手动审批与执行展示。
 */
export function InteractionCard({
  event, sessionId, client, scope, pendingState, historical = false, onState, onRefresh, onRetryPending,
}: InteractionCardProps) {
  const [localState, setLocalState] = useState<string | null>(null);
  const [error, setError] = useState('');
  const eventId = event?.eventId;
  const phase = useSyncExternalStore(
    subscribeAutoExecution,
    () => autoExecutionPhase(eventId || ''),
    () => autoExecutionPhase(eventId || ''),
  );
  const status = localState || pendingState || event?.status || 'pending';
  const persisted = event?.persisted ?? event?.actionable ?? !historical;
  const payload = event?.payload || {};
  const desktop = payload.event_key === 'desktop_tool';
  const permissionMode = String(payload.permission_mode ?? payload.mode ?? '');
  const blocking = Boolean(event?.blocking ?? payload?.blocking);
  const busy = ['claiming', 'executing', 'reporting', 'submitting', 'processing'].includes(status);
  const done = ['succeeded', 'failed', 'canceled', 'expired', 'claimed_elsewhere'].includes(status);
  const pendingRetry = status === 'pending_retry';
  const inFlightRef = useRef(false);

  // 本机判定：事件不再携带 action / decision_source / policy_version。
  // read 风险恒自动执行；write / execute 按冻结权限模式与模型自述（ai_review）判定是否需要人工批准。
  const desktopRisk = desktop ? readDesktopRisk(event, payload) : undefined;
  const isMatrix = desktop && desktopRisk !== undefined;
  const matrixMode = isMatrix ? readPermissionMode(payload) : '';
  const aiReview = isMatrix && matrixMode === 'auto_review' ? readAIReview(event, payload) : undefined;
  // 与自动执行状态机一致：只有 decision=allow 且理由非空才算自述放行，其余一律转人工批准展示。
  const aiReviewAllowed = aiReview?.decision === 'allow' && Boolean(aiReview.reason);
  const argsHash = event.argsHash || looseString(payload, 'args_hash') || '';
  const matrixRead = isMatrix && desktopRisk === 'read';
  const matrixAutoReview = isMatrix && !matrixRead
    && matrixMode === 'auto_review' && aiReviewAllowed;
  const matrixAutoFullAccess = isMatrix && !matrixRead && matrixMode === 'full_access';
  const matrixAuto = matrixRead || matrixAutoReview || matrixAutoFullAccess;
  const matrixManual = isMatrix && !matrixAuto;
  // 自动审批模式下模型自述未放行（含缺失、非法结论）一律转人工批准展示。
  const matrixManualReview = matrixManual && matrixMode === 'auto_review';
  // 自动执行被阻止（授权撤销、模式切换、轮次失效等）时提示原授权失效并只允许拒绝。
  const authInvalidated = isMatrix && phase === 'blocked';
  const write = isMatrix ? matrixManual : eventRequiresApproval(payload);

  const resultRecord = event?.result && typeof event.result === 'object' && !Array.isArray(event.result)
    ? event.result as Record<string, unknown>
    : undefined;
  const resultError = typeof resultRecord?.error === 'string' ? resultRecord.error : '';
  const pendingRecord = desktop && eventId && scope ? getPendingResult(scope, eventId) : null;
  const pendingResult = pendingRecord?.result;
  const pendingResultError = pendingResult && typeof pendingResult === 'object'
    ? String((pendingResult as { error?: unknown }).error || '')
    : '';
  const unknownResult = isUnknownResult(event.result) || isUnknownResult(pendingResult);
  const autoFailed = isMatrix && phase === 'failed';
  const failedState = status === 'failed' || resultRecord?.ok === false || autoFailed;
  const failureText = resultError || pendingResultError || (autoFailed ? '自动执行未完成' : '');
  const desktopArgs = matrixManual ? readArgs(payload) : undefined;
  const desktopWorkspace = looseString(payload, 'workspace');

  const showMatrixRejectButton = isMatrix && !pendingRetry && !done && (matrixManual || authInvalidated);
  const showMatrixApproveButton = isMatrix && matrixManual && !done && !authInvalidated && !pendingRetry;
  const showMatrixSucceeded = isMatrix && !pendingRetry && !authInvalidated
    && (phase === 'succeeded' || (done && status === 'succeeded'));
  // 失败、待补报与结果未知都允许补报已有回执（只补报、不重跑）。
  const showMatrixRetryButton = isMatrix && !authInvalidated && !pendingRetry && !showMatrixSucceeded
    && (phase === 'failed' || Boolean(pendingRecord) || unknownResult || status === 'failed');

  const handleClick = useCallback(async () => {
    if (!client || !eventId || busy || done || pendingRetry || !persisted || inFlightRef.current) return;
    if (desktop && matrixManual && !argsHash) {
      setError('缺少 args_hash，无法提交批准');
      return;
    }
    inFlightRef.current = true;
    setError('');
    const requiresApproval = isMatrix ? matrixManual : write;
    let result;
    try {
      result = await runClientEvent(client, {
        scope,
        sessionId,
        eventId,
        claim: desktop ? { type: requiresApproval ? 'approve' : 'client_execute', target_id: eventId,
          ...(requiresApproval ? { args_hash: argsHash } : {}),
          payload: { device: device() } } : undefined,
        executeCallback: async (grant) => {
          if (desktop) return executeDesktop(grant, eventId, payload);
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
    if (desktop && result?.state === 'succeeded' && (result.result as {ok?:boolean})?.ok === false) {
      const failure = result.result as { error?: string; unknown?: boolean };
      setLocalState('failed');
      setError(failure.unknown
        ? `执行结果未知，请人工核对：${failure.error || '未知原因'}`
        : String(failure.error || '工具执行失败'));
    }
    if (result?.state === 'succeeded' || result?.state === 'claimed_elsewhere') {
      onRefresh?.();
    }
  }, [argsHash, busy, client, desktop, done, event?.type, eventId, isMatrix, matrixManual, onRefresh, onState,
    payload, pendingRetry, persisted, scope, sessionId, write]);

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

  async function reject() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setError('');
    try {
      assertOk(await client.sendAction({ type: 'reject', target_id: eventId, payload: { device: device() } },
        {sessionId, idempotencyKey: newId()}));
      setLocalState('canceled');
      onRefresh?.();
    } catch (e) { setError(String(e)); }
    finally { inFlightRef.current = false; }
  }
  if (!eventId) return null;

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

      {desktop && (
        <Collapsible
          open={!done}
          className="mb-3 text-xs"
          summaryClassName="break-all"
          trigger={
            <>
              {String(payload.name ?? '')}
              {payload.revision !== undefined && payload.revision !== '' && <> · revision {String(payload.revision)}</>}
              {payload.workspace ? <> · {String(payload.workspace)}</> : null}
              {permissionMode ? <> · {modeText(permissionMode)}</> : null}
              {payload.manifest_digest ? <> · manifest_digest {String(payload.manifest_digest)}</> : null}
            </>
          }
        >
          <pre className="ihub-scroll-thin mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3">{JSON.stringify(payload.arguments, null, 2)}</pre>
        </Collapsible>
      )}

      {matrixAuto && (
        <div className="mb-2 space-y-1 text-xs">
          <p className="font-medium text-foreground">
            {matrixAutoReview ? '模型自述放行，已自动执行' : '已按当前权限模式自动执行'}
          </p>
          {matrixAutoReview && (
            <>
              <p className="break-all text-muted-foreground">自述理由：{aiReview?.reason || '未提供'}</p>
              <p className="break-all text-muted-foreground">审核模型：{aiReview?.model || '未提供'}</p>
            </>
          )}
          <p className="text-muted-foreground">当前阶段：{PHASE_TEXT[phase] || phase}</p>
          {authInvalidated && (
            <p role="alert" className="text-destructive">原授权已失效，自动执行已停止；不会重新执行或降级重跑。</p>
          )}
        </div>
      )}

      {matrixManualReview && (
        <div className="mb-2 space-y-1 text-xs">
          <p className="font-medium text-foreground">
            {aiReview ? '模型自述未放行，需人工批准' : '未提供有效自述放行结论，需人工批准'}
          </p>
          {aiReview && (
            <>
              <p className="break-all text-muted-foreground">自述理由：{aiReview.reason || '未提供'}</p>
              <p className="break-all text-muted-foreground">审核模型：{aiReview.model || '未提供'}</p>
            </>
          )}
        </div>
      )}

      {matrixManual && (
        <>
          <V2ApprovalDetails
            name={String(payload.name ?? event?.title ?? '')}
            args={desktopArgs}
            workspace={desktopWorkspace}
          />
          {authInvalidated && (
            <p role="alert" className="mb-2 text-xs text-destructive">
              原授权已失效，不能继续执行；不会重新执行或降级重跑。
            </p>
          )}
          {!argsHash && !done && !authInvalidated && (
            <p className="mb-2 text-xs text-destructive">缺少 args_hash，无法提交批准。</p>
          )}
        </>
      )}

      {!isMatrix && desktop && !done && !pendingRetry && <Button className="mr-2" size="sm" variant="outline" disabled={busy || !persisted} onClick={() => void reject()}>拒绝</Button>}
      {Boolean(payload?.description) && (
        <p className="mb-2 text-xs leading-relaxed text-muted-foreground">{String(payload.description)}</p>
      )}
      {desktop && unknownResult && (
        <p className="mb-2 text-xs text-destructive">工具执行结果未知，请人工核对；不会自动重试或重跑。</p>
      )}
      {isMatrix && (failedState || failureText) && !pendingRetry && (
        <p role="alert" className="mb-2 text-xs text-destructive">
          {failureText ? `执行失败：${failureText}` : '执行失败'}
          {unknownResult ? '；请人工核对。' : '；不会自动重试或重跑。'}
        </p>
      )}
      {desktop && event.result != null && (
        <Collapsible className="my-2 text-xs" trigger="执行结果">
          <pre className="ihub-scroll-thin max-h-60 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(event.result, null, 2)}</pre>
        </Collapsible>
      )}
      {!desktop && event?.result !== undefined && (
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
      {isMatrix && (phase === 'failed' || unknownResult || status === 'failed') && !pendingRetry && (
        <p className="mb-2 text-[11px] text-muted-foreground">
          执行未完成或结果未知；如已有执行结果，仅可核对并补报已有结果，不会重新执行或重跑。
        </p>
      )}

      {!isMatrix && (
        pendingRetry ? (
          <Button size="sm" variant="outline" onClick={() => void handleRetryPending()}>
            核对并补报回执
          </Button>
        ) : !done ? (
          <Button size="sm" variant="primary" disabled={busy || !persisted || !client} onClick={() => void handleClick()}>
            {busy ? '处理中…' : persisted ? desktop && write ? '批准并执行' : String(payload?.action_label || '执行') : '等待落库确认…'}
          </Button>
        ) : status === 'succeeded' ? (
          <p className="text-xs text-success">已回传结果</p>
        ) : null
      )}

      {isMatrix && (
        pendingRetry ? (
          <Button size="sm" variant="outline" onClick={() => void handleRetryPending()}>
            核对并补报回执
          </Button>
        ) : (
          <>
            {showMatrixRejectButton && (
              <Button className="mr-2" size="sm" variant="outline" disabled={busy || !persisted} onClick={() => void reject()}>拒绝</Button>
            )}
            {showMatrixApproveButton && (
              <Button size="sm" variant="primary" disabled={busy || !persisted || !client || !argsHash} onClick={() => void handleClick()}>
                {busy ? '处理中…' : persisted ? '批准并执行' : '等待落库确认…'}
              </Button>
            )}
            {showMatrixRetryButton && (
              <Button size="sm" variant="outline" onClick={() => void handleRetryPending()}>
                核对并补报回执
              </Button>
            )}
            {showMatrixSucceeded && (
              <p className="text-xs text-success">已回传结果</p>
            )}
          </>
        )
      )}
    </div>
  );
}

export default InteractionCard;
