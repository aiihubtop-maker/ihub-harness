// Auth 返回两类时间：RFC3339 字符串（用户、租户、API Key）与 Unix 数字（入驻申请）。
export function formatTime(value) {
  if (value === null || value === undefined || value === '') return '-';
  const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function isExpired(expiresAt) {
  if (!expiresAt) return false;
  const date = typeof expiresAt === 'number' ? new Date(expiresAt < 1e12 ? expiresAt * 1000 : expiresAt) : new Date(expiresAt);
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now();
}
