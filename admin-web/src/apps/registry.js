// qiankun 子应用注册表：各服务 web 子应用独立构建部署，基座按路由加载。
// 生产环境通过同源子路径部署在 admin.example.com 下，避免跨域与 mTLS 证书重复校验。
const isProd = import.meta.env.PROD;

export const microApps = [
  {
    name: 'auth',
    entry: isProd ? '/subapps/auth/' : '//localhost:5184',
    activeRule: '/auth',
    label: '身份权限',
    group: 'core',
    status: 'live',
    desc: '用户角色、功能权限、套餐与 API Key 签发吊销。',
  },
  {
    name: 'agent-platform',
    entry: isProd ? '/subapps/agent-platform/' : '//localhost:5186',
    activeRule: '/platform',
    label: 'Agent 平台',
    group: 'core',
    status: 'live',
    desc: '智能体编排、提示词版本管理、模型网关与 MCP 工具接入。',
  },
];
