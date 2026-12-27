import React from 'react';
import { createRoot } from 'react-dom/client';
import { registerMicroApps, start } from 'qiankun';
import Layout from './layout/Layout.jsx';
import { microApps } from './apps/registry.js';
import './styles.css';

// 共享状态经基座下发：登录态。子应用间不直接通信。
const sharedProps = {
  getToken: () => localStorage.getItem('admin_token') ?? '',
};

// 仅注册已上线的子应用，规划中模块由基座渲染占位卡片，避免控制台报错
registerMicroApps(
  microApps
    .filter((app) => app.status === 'live')
    .map((app) => ({
      name: app.name,
      entry: app.entry,
      container: '#subapp-container',
      activeRule: app.activeRule,
      props: sharedProps,
    })),
);

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <Layout />
  </React.StrictMode>,
);

start({ sandbox: { strictStyleIsolation: false } });
