import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import qiankun from 'vite-plugin-qiankun';

// 子应用名必须与基座注册名一致（admin-web/src/apps/registry.js 的 name: 'auth'）。
const APP_NAME = 'auth';
const DEV_PORT = 5184;

// 管理端只连内网 Auth（默认 8112）。按红线，管理后台接口绝不走公网 Gateway，
// 因此这里不配置任何 Gateway 或 Streamer 代理。
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const authTarget = env.VITE_AUTH_BASE || 'http://127.0.0.1:8112';
  const isProd = mode === 'production';
  // qiankun 开发模式与 Vite 热更新冲突，默认关闭；需要 dev 直连子应用时设 VITE_QIANKUN_DEV=true。
  const qiankunDev = !isProd && env.VITE_QIANKUN_DEV === 'true';
  // 作为子应用时，入口脚本会被插件内联成 import(...)，相对路径会按基座地址解析而失效，
  // 因此 base 必须是子应用自己的绝对地址：开发/预览用本地端口，生产用 VITE_SUBAPP_BASE。
  const subAppBase = env.VITE_SUBAPP_BASE || (isProd ? '' : `http://localhost:${DEV_PORT}/`);
  if (isProd && !subAppBase) {
    console.warn(
      '[auth-web] 未设置 VITE_SUBAPP_BASE：生产构建使用相对 base，独立部署可用，但被 qiankun 基座加载会失败。',
    );
  }

  return {
    base: subAppBase || './',
    plugins: [react(), qiankun(APP_NAME, { useDevMode: qiankunDev })],
    server: {
      port: DEV_PORT,
      origin: `http://localhost:${DEV_PORT}`,
      cors: true,
      headers: { 'Access-Control-Allow-Origin': '*' },
      hmr: qiankunDev ? false : undefined,
      proxy: {
        '/api': authTarget,
      },
    },
    preview: {
      port: DEV_PORT,
      cors: true,
      headers: { 'Access-Control-Allow-Origin': '*' },
    },
    build: {
      // 内网管理端：把框架与组件库拆成独立 chunk 便于缓存，体积上限按实际产物放宽。
      chunkSizeWarningLimit: 1500,
      rollupOptions: {
        output: {
          manualChunks: {
            react: ['react', 'react-dom', 'react-router-dom'],
            antd: ['antd', '@ant-design/icons'],
          },
        },
      },
    },
  };
});
