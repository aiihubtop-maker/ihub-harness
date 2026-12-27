import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api/v1/stream': 'http://localhost:8102',
      '/api': 'http://localhost:8101',
    },
  },
  build: {
    rollupOptions: {
      output: {
        // 不做手工分块：React.lazy 的动态边界由 Vite 自然切分，
        // 手工 manualChunks 会把懒加载依赖与入口静态关联，
        // 导致 Vite 在 HTML 里写入 modulepreload，反而拖累首屏。
        // 各 shiki 语言包由其自身的动态 import 拆成独立 chunk。
        manualChunks(id) {
          // 仅 shiki 核心（不含语言包）单独成块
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
    include: ['tests/**/*.test.ts'],
    globals: false,
  },
});
