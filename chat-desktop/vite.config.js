import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

// Tauri 通过自定义协议加载 frontendDist，相对资源路径不依赖宿主 origin 与挂载前缀。
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
    dedupe: ['react', 'react-dom'],
  },
  clearScreen: false,
  // Tauri 期望固定端口，devUrl 与 tauri.conf.json 一致。
  // 桌面端无同源代理：Gateway/Streamer 绝对地址由 src/runtime-config.js 解析。
  // src-tauri 由 Tauri CLI 自己监听；Vite 不看这个目录，
  // 否则 Windows 下 cargo 正在写入 target/debug 时 watch 会抛 EBUSY 并让 dev server 崩溃。
  server: {
    port: 5175,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    rollupOptions: {
      output: {
        // 只对 shiki 核心单独成块，其余交给 Vite 自然分块（避免 modulepreload 拖累首屏）；
        // shiki 语言包必须直接引用 @shikijs/langs/<lang>，见 CodeBlock.tsx。
        manualChunks(id) {
          if (id.includes('node_modules/shiki/')
            || id.includes('node_modules/@shikijs/core')
            || id.includes('node_modules/@shikijs/engine')
            || id.includes('node_modules/@shikijs/themes')
            || id.includes('node_modules/@shikijs/types')
            || id.includes('node_modules/@shikijs/vscode-textmate')) {
            return 'shiki';
          }
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'node',
    // 只跑 Vitest 用例；tests/*.test.mjs 走 node --test（见 package.json）
    include: ['tests/**/*.test.ts'],
    globals: false,
  },
});
