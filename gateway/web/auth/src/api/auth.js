import { request } from './client.js';

// ---- 认证（管理端直连内网 gateway /api/v1/auth）----

// purpose: register | login | reset_password。登录与找回密码只向账号绑定邮箱发码。
export function sendEmailCode({ purpose, email, username, password }) {
  const body = { purpose };
  if (email) body.email = email;
  if (username) body.username = username;
  if (password) body.password = password;
  return request('/api/v1/auth/email-code', { method: 'POST', body });
}

export function login({ username, password, email, emailCode }) {
  const body = {};
  if (username) body.username = username;
  if (password) body.password = password;
  if (email) body.email = email;
  if (emailCode) body.email_code = emailCode;
  return request('/api/v1/auth/login', { method: 'POST', body });
}

export function me({ token }) {
  return request('/api/v1/auth/me', { token });
}

export function updateMe({ token, nickname, avatarUrl }) {
  const body = {};
  if (nickname !== undefined) body.nickname = nickname;
  if (avatarUrl !== undefined) body.avatar_url = avatarUrl;
  return request('/api/v1/auth/me', { method: 'PATCH', token, body });
}

export function logout({ token }) {
  return request('/api/v1/auth/logout', { method: 'POST', token, body: {} });
}

// ---- 管理接口（SessionAuth + RequireAdmin）----

export const admin = {
  listUsers: ({ token }) => request('/api/v1/auth/admin/users', { token }),

  createUser: ({ token, username, email, password, roles }) =>
    request('/api/v1/auth/admin/users', {
      method: 'POST',
      token,
      body: { username, email, password, roles },
    }),

  updateUser: ({ token, id, roles, features, disabled }) => {
    const body = {};
    if (features !== undefined) body.features = features;
    if (roles !== undefined) body.roles = roles;
    if (disabled !== undefined) body.disabled = disabled;
    return request(`/api/v1/auth/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', token, body });
  },

  listApiKeys: ({ token, userId }) =>
    request(`/api/v1/auth/admin/api-keys${userId ? `?user_id=${encodeURIComponent(userId)}` : ''}`, { token }),

  createApiKey: ({ token, userId, ttlDays }) =>
    request('/api/v1/auth/admin/api-keys', {
      method: 'POST',
      token,
      body: { user_id: userId, ttl_days: ttlDays || 0 },
    }),

  revokeApiKey: ({ token, id }) =>
    request(`/api/v1/auth/admin/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE', token }),
};
