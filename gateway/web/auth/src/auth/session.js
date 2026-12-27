// 管理端登录态存储。
// 令牌与 admin-web 基座共享同一 localStorage 键，子应用与基座同源；与用户端 chat-web 键名隔离。

const TOKEN_KEY = 'admin_token';
const IDENTITY_KEY = 'admin_identity';

function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // 隐私模式或配额不足时降级为仅内存态，不阻断登录流程
  }
}

export const session = {
  getToken() {
    return read(TOKEN_KEY) || '';
  },
  getIdentity() {
    const raw = read(IDENTITY_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  },
  save(token, identity) {
    write(TOKEN_KEY, token);
    write(IDENTITY_KEY, JSON.stringify(identity ?? null));
  },
  clear() {
    write(TOKEN_KEY, null);
    write(IDENTITY_KEY, null);
  },
};

export function isAdmin(identity) {
  return Array.isArray(identity?.roles) && identity.roles.includes('admin');
}

export function isPlatformAdmin(identity) {
  return Array.isArray(identity?.roles) && identity.roles.includes('platform_admin');
}
