// 本地预览开关：跳过登录直接看界面。
// 两个条件同时满足才生效——Vite 开发服务器（import.meta.env.DEV）且显式设置
// VITE_DEV_NO_AUTH=true。生产构建里 DEV 恒为 false，因此免登录不可能被打进发布产物。
export const DEV_NO_AUTH = Boolean(import.meta.env.DEV) && import.meta.env.VITE_DEV_NO_AUTH === 'true';

export const DEV_TOKEN = 'dev-no-auth';

// 预览身份只用于填充界面（上下文卡、角色菜单），不会写入 localStorage。
export const DEV_IDENTITY = {
  user_id: 'u_dev_local',
  username: 'dev',
  nickname: '本地预览',
  email: 'dev@local.invalid',
  plan: 'free',
  roles: ['admin', 'platform_admin'],
};
