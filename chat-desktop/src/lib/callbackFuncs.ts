export interface CallbackFuncContext {
  eventId: string;
  eventName: string;
  eventData?: Record<string, unknown>;
}

export type CallbackFuncHandler = (
  args: Record<string, unknown>,
  ctx: CallbackFuncContext,
) => unknown | Promise<unknown>;

export interface CallbackFuncResult {
  func: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

const registry = new Map<string, CallbackFuncHandler>();

export function registerCallbackFunc(name: string, handler: CallbackFuncHandler): () => void {
  const key = name.trim();
  if (!key) throw new Error('callback-func name required');
  registry.set(key, handler);
  return () => {
    if (registry.get(key) === handler) {
      registry.delete(key);
    }
  };
}

export function listCallbackFuncs(): string[] {
  return Array.from(registry.keys()).sort();
}

export async function executeCallbackFunc(
  name: string,
  args: Record<string, unknown> | undefined,
  ctx: CallbackFuncContext,
): Promise<CallbackFuncResult> {
  const key = name.trim();
  const handler = registry.get(key);
  if (!handler) {
    return { func: key, ok: false, error: `callback-func not registered: ${key}` };
  }
  try {
    const result = await handler(args || {}, ctx);
    return { func: key, ok: true, result };
  } catch (err) {
    return {
      func: key,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
