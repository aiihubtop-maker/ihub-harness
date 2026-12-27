import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import DesktopRoot from '@/desktop/DesktopRoot';
import { TooltipProvider } from '@/components/ui/tooltip';
import { installDesktopConfig } from './runtime-config.js';
import '@/index.css';
import '@/styles/structure.scss';
import '@/styles/desktop.scss';

const container = document.getElementById('root');
if (!container) throw new Error('#root not found');

// 桌面 WebView 没有同源代理：宿主注入 window.__IHUB_CONFIG__ > 构建期 VITE_* > 本机默认地址。
installDesktopConfig(window, import.meta.env);

createRoot(container).render(
  <StrictMode>
    <TooltipProvider delayDuration={200}>
      <DesktopRoot />
    </TooltipProvider>
  </StrictMode>,
);
