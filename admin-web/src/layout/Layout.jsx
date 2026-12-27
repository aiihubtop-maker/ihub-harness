import { useEffect, useMemo, useState } from 'react';
import { microApps } from '../apps/registry.js';
import MonitorPage from '../pages/MonitorPage.jsx';

function AppIcon({ name }) {
  const props = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
  switch (name) {
    case 'home':
      return (
        <svg {...props}>
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V20h14V9.5" />
        </svg>
      );
    case 'monitor':
      return (
        <svg {...props}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8" />
          <path d="M12 16v4" />
          <path d="m7 11 3-3 2.5 2.5L17 7" />
        </svg>
      );
    case 'auth':
      return (
        <svg {...props}>
          <path d="M12 3 4.5 6.5v5.2c0 4.6 3.2 8.7 7.5 9.8 4.3-1.1 7.5-5.2 7.5-9.8V6.5L12 3Z" />
          <path d="m9.2 12.2 2 2 3.8-4.2" />
        </svg>
      );
    case 'agent-platform':
      return (
        <svg {...props}>
          <rect x="4" y="6" width="16" height="12" rx="3" />
          <circle cx="9.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="14.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <path d="M12 6V3.5" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...props} width={15} height={15}>
          <path d="M12 3 5 6v5.2c0 4.3 2.9 8.1 7 9.3 4.1-1.2 7-5 7-9.3V6l-7-3Z" />
        </svg>
      );
    case 'arrow':
      return (
        <svg {...props} width={16} height={16}>
          <path d="M5 12h14" />
          <path d="m13 6 6 6-6 6" />
        </svg>
      );
    case 'external':
      return (
        <svg {...props} width={14} height={14}>
          <path d="M14 5h5v5" />
          <path d="M10 14 19 5" />
          <path d="M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4" />
        </svg>
      );
    case 'logout':
      return (
        <svg {...props} width={15} height={15}>
          <path d="M15 4h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-3" />
          <path d="M10 17l5-5-5-5" />
          <path d="M15 12H4" />
        </svg>
      );
    default:
      return null;
  }
}

function readIdentity() {
  try {
    const raw = localStorage.getItem('admin_identity');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default function Layout() {
  const [pathname, setPathname] = useState(window.location.pathname || '/');
  const [identity, setIdentity] = useState(readIdentity);
  const [hasToken, setHasToken] = useState(() => Boolean(localStorage.getItem('admin_token')));

  useEffect(() => {
    const sync = () => {
      setPathname(window.location.pathname || '/');
      setIdentity(readIdentity());
      setHasToken(Boolean(localStorage.getItem('admin_token')));
    };
    window.addEventListener('popstate', sync);
    window.addEventListener('storage', sync);
    const timer = window.setInterval(sync, 1200);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('storage', sync);
      window.clearInterval(timer);
    };
  }, []);

  const navigate = (e, rule) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (window.location.pathname === rule) return;
    window.history.pushState(null, '', rule);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const handleSignOut = () => {
    localStorage.removeItem('admin_token');
    localStorage.removeItem('admin_identity');
    setIdentity(null);
    setHasToken(false);
    window.location.reload();
  };

  const coreApps = useMemo(() => microApps.filter((a) => a.group === 'core'), []);
  const plannedApps = useMemo(() => microApps.filter((a) => a.group === 'planned'), []);
  const activeApp = useMemo(
    () => microApps.find((a) => pathname.startsWith(a.activeRule)) || null,
    [pathname],
  );
  const isHome = pathname === '/' || pathname === '';
  const isMonitor = pathname.startsWith('/monitor');
  const displayName = identity?.nickname || identity?.username || '管理员';

  return (
    <div className="admin-shell">
      <aside className="admin-sidebar">
        <a href="/" onClick={(e) => navigate(e, '/')} className="admin-brand">
          <img src="/ihub-icon.png" alt="ihub-agents" className="admin-brand__logo" />
          <div className="admin-brand__text">
            <span className="admin-brand__name">ihub-agents</span>
            <span className="admin-brand__sub">管理控制台</span>
          </div>
        </a>

        <div className="admin-nav">
          <a
            href="/"
            onClick={(e) => navigate(e, '/')}
            className={`admin-nav__item ${isHome ? 'is-active' : ''}`}
          >
            <span className="admin-nav__icon"><AppIcon name="home" /></span>
            <span className="admin-nav__label">工作台总览</span>
          </a>

          <a
            href="/monitor"
            onClick={(e) => navigate(e, '/monitor')}
            className={`admin-nav__item ${isMonitor ? 'is-active' : ''}`}
          >
            <span className="admin-nav__icon"><AppIcon name="monitor" /></span>
            <span className="admin-nav__label">监控大屏</span>
            <span className="admin-nav__dot is-live" title="实时监控" />
          </a>

          <div className="admin-nav__group">核心服务</div>
          {coreApps.map((app) => {
            const active = pathname.startsWith(app.activeRule);
            return (
              <a
                key={app.name}
                href={app.activeRule}
                onClick={(e) => navigate(e, app.activeRule)}
                className={`admin-nav__item ${active ? 'is-active' : ''}`}
              >
                <span className="admin-nav__icon"><AppIcon name={app.name} /></span>
                <span className="admin-nav__label">{app.label}</span>
                <span className="admin-nav__dot is-live" title="运行中" />
              </a>
            );
          })}

          <div className="admin-nav__group">扩展模块</div>
          {plannedApps.map((app) => {
            const active = pathname.startsWith(app.activeRule);
            return (
              <a
                key={app.name}
                href={app.activeRule}
                onClick={(e) => navigate(e, app.activeRule)}
                className={`admin-nav__item is-muted ${active ? 'is-active' : ''}`}
              >
                <span className="admin-nav__icon"><AppIcon name={app.name} /></span>
                <span className="admin-nav__label">{app.label}</span>
                <span className="admin-pill">待接入</span>
              </a>
            );
          })}
        </div>

        <div className="admin-sidebar__footer">
          <div className="admin-security-badge">
            <span className="admin-security-badge__icon"><AppIcon name="shield" /></span>
            <div className="admin-security-badge__text">
              <strong>mTLS 双向认证</strong>
              <span>内网直连 · 不经公网网关</span>
            </div>
          </div>
        </div>
      </aside>

      <div className="admin-main">
        <header className="admin-topbar">
          <div className="admin-breadcrumb">
            <span className="admin-breadcrumb__root">控制台</span>
            <span className="admin-breadcrumb__sep">/</span>
            <span className="admin-breadcrumb__cur">
              {isMonitor ? '监控大屏' : activeApp ? activeApp.label : '工作台总览'}
            </span>
          </div>

          <div className="admin-topbar__right">
            <span className="admin-env-chip">
              <span className="admin-env-chip__dot" />
              mTLS 受保护
            </span>

            {hasToken ? (
              <div className="admin-user-bar">
                <span className="admin-user-avatar">{String(displayName).slice(0, 1).toUpperCase()}</span>
                <span className="admin-user-meta">
                  <strong>{displayName}</strong>
                </span>
                <button type="button" className="admin-icon-btn" onClick={handleSignOut} title="退出登录">
                  <AppIcon name="logout" />
                </button>
              </div>
            ) : (
              <span className="admin-status-chip">未登录</span>
            )}

            <a
              href="https://chat.example.com"
              target="_blank"
              rel="noreferrer"
              className="admin-link-btn"
            >
              聊天端 <AppIcon name="external" />
            </a>
          </div>
        </header>

        <main className="admin-content">
          <div id="subapp-container" className={isHome || isMonitor ? 'is-hidden' : ''} />

          {isMonitor && <MonitorPage onNavigate={navigate} />}

          {isHome && (
            <div className="admin-home">
              <section className="admin-hero">
                <div>
                  <div className="admin-hero__eyebrow">IHUB-AGENTS CONTROL PLANE</div>
                  <h1 className="admin-hero__title">统一管理控制台</h1>
                  <p className="admin-hero__desc">
                    基于 qiankun 微前端基座聚合各微服务管理面。所有操作经由 mTLS 加密通道直连内网服务，与公网业务网关严格隔离。
                  </p>
                </div>
                <div className="admin-hero__stats">
                  <div className="admin-stat">
                    <strong>{coreApps.length}</strong>
                    <span>已上线子应用</span>
                  </div>
                  <div className="admin-stat">
                    <strong>{plannedApps.length}</strong>
                    <span>规划中模块</span>
                  </div>
                </div>
              </section>

              <section className="admin-section">
                <div className="admin-section__head">
                  <h2>核心服务</h2>
                  <span>点击卡片直接进入对应控制台</span>
                </div>
                <div className="admin-card-grid">
                  {coreApps.map((app) => (
                    <a
                      key={app.name}
                      href={app.activeRule}
                      onClick={(e) => navigate(e, app.activeRule)}
                      className="admin-app-card is-live"
                    >
                      <div className="admin-app-card__top">
                        <span className="admin-app-card__icon"><AppIcon name={app.name} /></span>
                        <span className="admin-badge is-live">
                          <span className="admin-badge__dot" /> 运行中
                        </span>
                      </div>
                      <h3>{app.label}</h3>
                      <p>{app.desc}</p>
                      <div className="admin-app-card__foot">
                        <code>{app.activeRule}</code>
                        <span className="admin-app-card__go">进入 <AppIcon name="arrow" /></span>
                      </div>
                    </a>
                  ))}
                </div>
              </section>

              <section className="admin-section">
                <div className="admin-section__head">
                  <h2>扩展模块（规划中）</h2>
                  <span>对应前端子应用尚未部署，后续可按需接入</span>
                </div>
                <div className="admin-card-grid is-compact">
                  {plannedApps.map((app) => (
                    <div key={app.name} className="admin-app-card is-planned">
                      <div className="admin-app-card__top">
                        <span className="admin-app-card__icon is-muted"><AppIcon name={app.name} /></span>
                        <span className="admin-badge is-planned">待接入</span>
                      </div>
                      <h3>{app.label}</h3>
                      <p>{app.desc}</p>
                      <div className="admin-app-card__foot">
                        <code>{app.activeRule}</code>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )}

          {activeApp && activeApp.status === 'planned' && (
            <div className="admin-empty">
              <div className="admin-empty__card">
                <span className="admin-empty__icon"><AppIcon name={activeApp.name} /></span>
                <h2>{activeApp.label}子应用待接入</h2>
                <p>{activeApp.desc}</p>
                <a href="/" onClick={(e) => navigate(e, '/')} className="admin-primary-btn">
                  返回工作台总览
                </a>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
