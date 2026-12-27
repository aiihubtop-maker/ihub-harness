import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { HashRouter } from 'react-router-dom';
import { qiankunWindow, renderWithQiankun } from 'vite-plugin-qiankun/dist/helper';
import App from './App.jsx';
import { AuthProvider } from './auth/AuthContext.jsx';
import { theme } from './theme.js';
import './styles.css';

let root = null;

// 作为 qiankun 子应用时挂到基座给的容器里；独立运行时挂到自身 index.html 的 #root。
function render(container) {
  const mountNode = container?.querySelector('#root') || document.getElementById('root');
  root = createRoot(mountNode);
  root.render(
    <StrictMode>
      <ConfigProvider locale={zhCN} theme={theme}>
        <AntdApp>
          <AuthProvider>
            <HashRouter>
              <App />
            </HashRouter>
          </AuthProvider>
        </AntdApp>
      </ConfigProvider>
    </StrictMode>,
  );
}

renderWithQiankun({
  bootstrap() {},
  mount(props) {
    render(props?.container);
  },
  update() {},
  unmount() {
    root?.unmount();
    root = null;
  },
});

if (!qiankunWindow.__POWERED_BY_QIANKUN__) {
  render();
}
