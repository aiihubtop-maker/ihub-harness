/**
 * localStorage 安全封装。
 *
 * 隐私模式/配额超限时浏览器会抛错，这里统一降级为「无持久化」，
 * 但绝不让存储异常打断主流程。
 */

export function getStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readItem(key: string): string | null {
  const st = getStorage();
  if (!st) return null;
  try {
    return st.getItem(key);
  } catch {
    return null;
  }
}

export function writeItem(key: string, value: string | null | undefined) {
  const st = getStorage();
  if (!st) return;
  try {
    if (value === null || value === undefined) st.removeItem(key);
    else st.setItem(key, value);
  } catch {
    // 忽略存储配额与隐私模式限制
  }
}

export function readJson<T>(key: string, fallback: T): T {
  const raw = readItem(key);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    writeItem(key, JSON.stringify(value));
  } catch {
    // 忽略序列化失败
  }
}

export function removeItem(key: string) {
  writeItem(key, null);
}

/** 按前缀遍历存储键（用于按 scope 清理流式进度）。 */
export function listKeysWithPrefix(prefix: string): string[] {
  const st = getStorage();
  if (!st) return [];
  const out: string[] = [];
  try {
    for (let i = 0; i < st.length; i += 1) {
      const k = st.key(i);
      if (k && k.startsWith(prefix)) out.push(k);
    }
  } catch {
    return out;
  }
  return out;
}
