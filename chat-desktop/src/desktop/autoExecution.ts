import type { DesktopRisk } from '@/desktop/tools';
import { runDesktopToolEvent, type ChatClientLike, type EventStateReport, type RunClientEventResult } from '@/lib/interaction/events';
import type { Scope } from '@/lib/types';

/**
 * 桌面端自动执行状态机（三模式审批矩阵）。
 *
 * 判定在本机完成：只读直接执行；写入与命令由冻结模式与模型自述决定是否自动批准
 * （完全访问预授权；自动审批需事件带 ai_review.decision=allow 且理由非空）。
 * DM 不再判定动作，自动批准同样登记为本人批准。
 *
 * 仅跟踪本机主动发起的实时轮次及其可追溯的 parent_run_id 续推；
 * 自动执行授权与轮次来源只保存在内存，不写入 localStorage，重启后不重建。
 * 判定与执行分离：shouldAutoExecute 只做校验，scheduleAutoExecution 负责并发去重与调用底座。
 */

export type AutoExecutionPhase =
  | 'idle' | 'claiming' | 'executing' | 'reporting'
  | 'succeeded' | 'failed' | 'blocked' | 'skipped';

export interface AutoAccessSnapshot {
  authorized: boolean;   // 账号两项权限齐全且运行在桌面宿主
  mode: string;          // 原生确认后的当前活动模式
  workspace: string;     // 当前有效执行目录
  fullAccess: boolean;   // 本机完全访问许可
}

export interface AutoExecutionRequest {
  runId: string;
  parentRunId?: string;
  eventId: string;
  payload: Record<string, unknown>;
  frozenMode: string;
  frozenWorkspace: string;
  persisted: boolean;
  live: boolean;
}

export interface AutoExecutionDeps {
  client: ChatClientLike;
  scope: Scope;
  sessionId?: string;
  current: () => AutoAccessSnapshot;
  isToolEnabled: (name: string) => boolean;
  registryRisk: (name: string) => DesktopRisk | undefined;
  onState?: (report: { eventId: string; phase: AutoExecutionPhase; reason?: string }) => void;
}

interface RootRunBinding {
  sessionId: string;
  scopeKey: string;
  frozenMode: string;
  frozenWorkspace: string;
}

const ACCESS_MODES = new Set(['write_approval', 'auto_review', 'full_access']);
const RISK_RANK: Record<DesktopRisk, number> = { read: 1, write: 2, execute: 3 };

const rootRuns = new Map<string, RootRunBinding>();
const parentRuns = new Map<string, string>();
const invalidatedRuns = new Map<string, string>();
const eventPhases = new Map<string, AutoExecutionPhase>();
const terminalResults = new Map<string, { phase: AutoExecutionPhase; reason?: string }>();
const inFlight = new Map<string, Promise<{ phase: AutoExecutionPhase; reason?: string }>>();
const listeners = new Set<() => void>();
/** 清理代数：clearAutoExecution 后旧的在途流程立即失效，不得继续认领/执行。 */
let epoch = 0;

function notify() {
  for (const fn of Array.from(listeners)) {
    try {
      fn();
    } catch {
      // 订阅者异常不得影响自动执行状态机。
    }
  }
}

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
  if (!record) return undefined;
  const target = name.replace(/_/g, '').toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.replace(/_/g, '').toLowerCase() === target && typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return undefined;
}

/** 沿 parent_run_id 链路追溯本机绑定的根轮次；请求自带的首个 parentRunId 也参与追溯。 */
function rootOfRun(runId: string, firstParent?: string): string | undefined {
  if (!runId) return undefined;
  let current: string | undefined = runId;
  let usedFirstParent = false;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    if (rootRuns.has(current)) return current;
    const bound = parentRuns.get(current);
    if (bound) {
      current = bound;
      continue;
    }
    if (!usedFirstParent && current === runId && firstParent) {
      usedFirstParent = true;
      current = firstParent;
      continue;
    }
    return undefined;
  }
  return undefined;
}

function invalidationReason(req: AutoExecutionRequest, rootRunId?: string): string | undefined {
  const starts = [req.runId, req.parentRunId, rootRunId].filter((id): id is string => Boolean(id));
  for (const start of starts) {
    let current: string | undefined = start;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const reason = invalidatedRuns.get(current);
      if (reason !== undefined) return reason;
      current = parentRuns.get(current);
    }
  }
  return undefined;
}

interface AutoEvaluation {
  allowed: boolean;
  phase: 'skipped' | 'blocked';
  reason?: string;
}

/** 判定是否允许自动执行；拒绝时区分「不适用（skipped）」与「安全条件阻止（blocked）」。 */
function evaluateAutoExecution(req: AutoExecutionRequest, deps: AutoExecutionDeps): AutoEvaluation {
  if (!req || req.live !== true) {
    return { allowed: false, phase: 'skipped', reason: '非本机实时轮次，禁止自动执行' };
  }
  if (req.persisted !== true) {
    return { allowed: false, phase: 'blocked', reason: '事件尚未经 DM 落库确认，禁止自动执行' };
  }
  if (!req.eventId) {
    return { allowed: false, phase: 'blocked', reason: '缺少事件标识，禁止自动执行' };
  }
  if (!req.runId) {
    return { allowed: false, phase: 'blocked', reason: '缺少轮次标识，禁止自动执行' };
  }

  const rootRunId = rootOfRun(req.runId, req.parentRunId);
  if (!rootRunId) {
    return { allowed: false, phase: 'blocked', reason: '轮次非本机主动发起或无法追溯根轮次，禁止自动执行' };
  }
  const binding = rootRuns.get(rootRunId);
  if (!binding) {
    return { allowed: false, phase: 'blocked', reason: '缺少本机根轮次授权记录，禁止自动执行' };
  }
  if (binding.frozenMode !== req.frozenMode) {
    return { allowed: false, phase: 'blocked', reason: '冻结权限模式与本机轮次记录不一致' };
  }
  if (binding.frozenWorkspace !== req.frozenWorkspace) {
    return { allowed: false, phase: 'blocked', reason: '冻结工作目录与本机轮次记录不一致' };
  }

  const invalid = invalidationReason(req, rootRunId);
  if (invalid !== undefined) {
    return { allowed: false, phase: 'blocked', reason: `轮次已失效：${invalid}` };
  }

  const payload = req.payload || {};
  const isV2 = Boolean(
    looseString(payload, 'revision')
    && looseString(payload, 'manifest_digest')
    && looseString(payload, 'tool_call_id'),
  );
  if (!isV2) {
    return { allowed: false, phase: 'skipped', reason: '仅支持 v2 动态清单事件' };
  }

  const name = looseString(payload, 'name');
  if (!name) {
    return { allowed: false, phase: 'blocked', reason: '事件缺少工具名称，无法自动执行' };
  }
  if (!deps.isToolEnabled(name)) {
    return { allowed: false, phase: 'blocked', reason: `工具 ${name} 未启用，禁止自动执行` };
  }

  const registry = deps.registryRisk(name);
  if (!registry || RISK_RANK[registry] === undefined) {
    return { allowed: false, phase: 'blocked', reason: `无法核实工具 ${name} 的注册表风险` };
  }
  const declaredRaw = looseString(payload, 'risk');
  const declared = declaredRaw ? declaredRaw.trim().toLowerCase() as DesktopRisk : undefined;
  if (!declared || RISK_RANK[declared] === undefined) {
    return { allowed: false, phase: 'blocked', reason: '事件缺少合法风险声明，禁止自动执行' };
  }
  if (RISK_RANK[declared] < RISK_RANK[registry]) {
    return { allowed: false, phase: 'blocked', reason: `事件声明风险 ${declared} 低于注册表风险 ${registry}，禁止自动执行` };
  }

  // 写入与命令一律走 approve：完全访问由模式预授权，自动审批由模型自述放行，其余转人工。
  // DM 不再判定动作，自动批准同样登记为本人批准。
  if (RISK_RANK[declared] > RISK_RANK.read) {
    if (req.frozenMode === 'full_access') {
      // 模式预授权：直接自动批准。
    } else if (req.frozenMode === 'auto_review') {
      const review = looseField(payload, 'ai_review');
      const reviewRecord = review && typeof review === 'object' && !Array.isArray(review)
        ? review as Record<string, unknown>
        : undefined;
      const decision = (looseString(reviewRecord, 'decision') || '').trim().toLowerCase();
      const reviewReason = (looseString(reviewRecord, 'reason') || '').trim();
      if (decision !== 'allow' || !reviewReason) {
        return { allowed: false, phase: 'skipped', reason: '模型未明确自述放行，转人工处理' };
      }
    } else {
      return { allowed: false, phase: 'skipped', reason: '当前模式需要本人批准，禁止自动执行' };
    }
  }

  if (!req.frozenMode || !ACCESS_MODES.has(req.frozenMode)) {
    return { allowed: false, phase: 'blocked', reason: '冻结权限模式无效，禁止自动执行' };
  }
  if (!req.frozenWorkspace || !req.frozenWorkspace.trim()) {
    return { allowed: false, phase: 'blocked', reason: '冻结工作目录为空，禁止自动执行' };
  }
  const snapshot = deps.current();
  if (!snapshot || !snapshot.authorized) {
    return { allowed: false, phase: 'blocked', reason: '账号未授权本地工具或非桌面宿主，禁止自动执行' };
  }
  if (snapshot.mode !== req.frozenMode) {
    return { allowed: false, phase: 'blocked', reason: `当前权限模式 ${snapshot.mode} 与冻结模式 ${req.frozenMode} 不一致` };
  }
  if (!snapshot.workspace || !snapshot.workspace.trim() || snapshot.workspace !== req.frozenWorkspace) {
    return { allowed: false, phase: 'blocked', reason: '当前有效工作目录与冻结目录不一致，禁止自动执行' };
  }
  if (req.frozenMode === 'full_access' && !snapshot.fullAccess) {
    return { allowed: false, phase: 'blocked', reason: '本机完全访问许可已关闭，禁止自动执行' };
  }

  return { allowed: true, phase: 'skipped' };
}

function mapClientState(report: EventStateReport): { phase: AutoExecutionPhase; reason?: string } {
  const result = report.result;
  const resultRecord = result && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : undefined;
  switch (report.state) {
    case 'claiming':
      return { phase: 'claiming' };
    case 'executing':
      return { phase: 'executing' };
    case 'reporting':
      return { phase: 'reporting' };
    case 'succeeded':
      if (resultRecord?.ok === false) {
        const error = typeof resultRecord.error === 'string' && resultRecord.error
          ? resultRecord.error
          : '工具执行失败';
        return { phase: 'failed', reason: error };
      }
      return { phase: 'succeeded' };
    case 'pending_retry':
      return { phase: 'failed', reason: report.error || '结果回传失败，等待补报' };
    case 'claimed_elsewhere':
      return { phase: 'skipped', reason: '事件已被其他端认领或处理' };
    case 'claim_failed':
      return { phase: 'blocked', reason: report.error || '认领失败' };
    default:
      return { phase: 'failed', reason: report.error };
  }
}

function finalFromResult(result: RunClientEventResult): { phase: AutoExecutionPhase; reason?: string } {
  if (result.state === 'succeeded') {
    const resultRecord = result.result && typeof result.result === 'object' && !Array.isArray(result.result)
      ? result.result as Record<string, unknown>
      : undefined;
    if (resultRecord?.ok === false) {
      const error = typeof resultRecord.error === 'string' && resultRecord.error
        ? resultRecord.error
        : '工具执行失败';
      return { phase: 'failed', reason: error };
    }
    return { phase: 'succeeded' };
  }
  if (result.state === 'claimed_elsewhere') {
    return { phase: 'skipped', reason: '事件已被其他端认领或处理' };
  }
  if (result.state === 'claim_failed') {
    return { phase: 'blocked', reason: result.error || '认领失败' };
  }
  return { phase: 'failed', reason: result.error || '结果回传失败，等待补报' };
}

function reportPhase(
  eventId: string,
  phase: AutoExecutionPhase,
  reason: string | undefined,
  deps: AutoExecutionDeps,
  startedEpoch?: number,
) {
  // 已清理或已失效的旧流程不再写入内存状态，只由底座按原事件补报/回传。
  if (startedEpoch !== undefined && startedEpoch !== epoch) return;
  eventPhases.set(eventId, phase);
  deps.onState?.({ eventId, phase, ...(reason ? { reason } : {}) });
  notify();
}

async function runScheduled(
  req: AutoExecutionRequest,
  deps: AutoExecutionDeps,
  startedEpoch: number,
): Promise<{ phase: AutoExecutionPhase; reason?: string }> {
  const { eventId } = req;
  const authorize = () => {
    if (startedEpoch !== epoch) return false;
    return evaluateAutoExecution(req, deps).allowed;
  };

  let result: RunClientEventResult;
  try {
    result = await runDesktopToolEvent(deps.client, {
      scope: deps.scope,
      sessionId: deps.sessionId,
      eventId,
      payload: req.payload,
      authorize,
      onState: (report) => {
        const mapped = mapClientState(report);
        reportPhase(eventId, mapped.phase, mapped.reason, deps, startedEpoch);
      },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    reportPhase(eventId, 'failed', reason, deps, startedEpoch);
    return { phase: 'failed', reason };
  }

  const final = finalFromResult(result);
  reportPhase(eventId, final.phase, final.reason, deps, startedEpoch);
  // 终态结果缓存：重复 final/persisted/后台通知不得二次领取或执行。
  if (startedEpoch === epoch && (result.state === 'succeeded' || result.state === 'claimed_elsewhere')) {
    terminalResults.set(eventId, final);
  }
  return final;
}

/** 绑定本机主动发起的根轮次及其冻结模式/目录；只存内存。 */
export function bindLocalRootRun(args: {
  runId: string;
  sessionId: string;
  scopeKey: string;
  frozenMode: string;
  frozenWorkspace: string;
}): void {
  const runId = args?.runId || '';
  if (!runId) return;
  rootRuns.set(runId, {
    sessionId: args.sessionId || '',
    scopeKey: args.scopeKey || '',
    frozenMode: args.frozenMode || '',
    frozenWorkspace: args.frozenWorkspace || '',
  });
  // 根轮次不沿用旧的父子映射，避免历史链污染。
  parentRuns.delete(runId);
}

/** 绑定续推轮次到父轮次；返回是否已可追溯到本机根轮次。 */
export function bindChildRun(childRunId: string, parentRunId: string): boolean {
  const child = childRunId || '';
  const parent = parentRunId || '';
  if (!child || !parent || child === parent) return false;
  if (rootRuns.has(child)) return true;
  let cursor: string | undefined = parent;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    if (cursor === child) return false;
    seen.add(cursor);
    cursor = parentRuns.get(cursor);
  }
  parentRuns.set(child, parent);
  return isLocalRun(child);
}

/** 轮次是否属于本机主动发起的根轮次或可追溯续推。 */
export function isLocalRun(runId: string): boolean {
  return rootOfRun(runId) !== undefined;
}

/** 标记轮次失效（取消/抢占/撤权等）：立即阻止该轮次及续推的新自动调用。 */
export function invalidateRun(runId: string, reason: string): void {
  if (!runId) return;
  invalidatedRuns.set(runId, reason || '轮次已失效');
}

/** 清理全部内存授权、轮次绑定与状态（重启/退出登录等）。 */
export function clearAutoExecution(): void {
  epoch += 1;
  rootRuns.clear();
  parentRuns.clear();
  invalidatedRuns.clear();
  eventPhases.clear();
  terminalResults.clear();
  inFlight.clear();
  notify();
}

/** 判定事件是否允许自动执行（不认领、不执行、不改状态）。 */
export function shouldAutoExecute(
  req: AutoExecutionRequest,
  deps: AutoExecutionDeps,
): { allowed: boolean; reason?: string } {
  const evaluation = evaluateAutoExecution(req, deps);
  return evaluation.allowed
    ? { allowed: true }
    : { allowed: false, reason: evaluation.reason };
}

/**
 * 调度自动执行：
 * - 先判定，不通过则上报 blocked/skipped 且不认领、不执行；
 * - 通过后经底座统一认领/执行/回传，authorize 每次实时校验授权、快照与失效状态；
 * - 同一 eventId 并发复用同一流程，终态重复派发直接返回，已领取但未回传的复用底座补报（不重跑）。
 */
export function scheduleAutoExecution(
  req: AutoExecutionRequest,
  deps: AutoExecutionDeps,
): Promise<{ phase: AutoExecutionPhase; reason?: string }> {
  const eventId = req?.eventId || '';
  if (!eventId) {
    return Promise.resolve({ phase: 'blocked', reason: '缺少事件标识，禁止自动执行' });
  }

  const terminal = terminalResults.get(eventId);
  if (terminal) return Promise.resolve({ ...terminal });

  const existing = inFlight.get(eventId);
  if (existing) return existing;

  const evaluation = evaluateAutoExecution(req, deps);
  if (!evaluation.allowed) {
    reportPhase(eventId, evaluation.phase, evaluation.reason, deps);
    return Promise.resolve({ phase: evaluation.phase, reason: evaluation.reason });
  }

  const startedEpoch = epoch;
  const run = runScheduled(req, deps, startedEpoch);
  inFlight.set(eventId, run);
  void run.finally(() => {
    if (inFlight.get(eventId) === run) inFlight.delete(eventId);
  }).catch(() => {
    // 失败由调用方处理，这里只负责清理在途登记。
  });
  return run;
}

/** 查询事件当前自动执行阶段。 */
export function autoExecutionPhase(eventId: string): AutoExecutionPhase {
  return eventPhases.get(eventId) ?? 'idle';
}

/** 查询事件自动执行终态原因（blocked / skipped / failed 等）。 */
export function autoExecutionReason(eventId: string): string {
  return terminalResults.get(eventId)?.reason || '';
}

/** 订阅自动执行阶段变化。 */
export function subscribeAutoExecution(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
