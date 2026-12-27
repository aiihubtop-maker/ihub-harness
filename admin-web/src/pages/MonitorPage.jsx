import { useCallback, useEffect, useMemo, useState } from 'react';

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtUptime(sec) {
  if (!sec || sec <= 0) return '—';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`;
  return `${mins} 分钟`;
}

function GaugeCard({ label, percent, detail, accent = 'brand' }) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const tone = clamped >= 85 ? 'danger' : clamped >= 65 ? 'warn' : accent;
  return (
    <div className="mon-gauge">
      <div className="mon-gauge__top">
        <span className="mon-gauge__label">{label}</span>
        <strong className={`mon-gauge__val is-${tone}`}>{clamped.toFixed(1)}%</strong>
      </div>
      <div className="mon-bar">
        <div className={`mon-bar__fill is-${tone}`} style={{ width: `${clamped}%` }} />
      </div>
      <div className="mon-gauge__detail">{detail}</div>
    </div>
  );
}

function HourlyChart({ series }) {
  const maxVal = useMemo(
    () => Math.max(1, ...series.map((d) => d.count || 0)),
    [series],
  );
  return (
    <div className="mon-chart">
      {series.map((d) => {
        const pct = Math.max(d.count > 0 ? 6 : 2, Math.round((d.count / maxVal) * 100));
        return (
          <div key={d.hour} className="mon-chart__col" title={`${d.hour} · ${d.count} 次请求`}>
            <div className="mon-chart__bar-wrap">
              <div
                className={`mon-chart__bar ${d.count > 0 ? 'has-val' : ''}`}
                style={{ height: `${pct}%` }}
              />
            </div>
            <span className="mon-chart__label">{d.hour.slice(0, 2)}</span>
          </div>
        );
      })}
    </div>
  );
}

export default function MonitorPage({ onNavigate }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastUpdated, setLastUpdated] = useState('');
  const [bans, setBans] = useState([]);
  const [banMsg, setBanMsg] = useState(null); // { type: 'ok' | 'err', text: string }
  const [banModal, setBanModal] = useState(null); // { mode: 'ban' | 'unban', ip: string, reason: string }
  const [banSubmitting, setBanSubmitting] = useState(false);

  const load = useCallback(async () => {
    const token = localStorage.getItem('admin_token') || '';
    if (!token) {
      setError('UNAUTHORIZED');
      setLoading(false);
      return;
    }
    try {
      const [resp, bansResp] = await Promise.all([
        fetch('/api/v1/monitor/overview', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch('/api/v1/monitor/bans', {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null),
      ]);
      if (resp.status === 401) {
        setError('UNAUTHORIZED');
        setLoading(false);
        return;
      }
      const env = await resp.json();
      if (!resp.ok || env.code !== 0) {
        setError(env.message || `请求失败（HTTP ${resp.status}）`);
        setLoading(false);
        return;
      }
      setData(env.data);
      if (bansResp && bansResp.ok) {
        const bEnv = await bansResp.json().catch(() => null);
        if (bEnv?.code === 0 && Array.isArray(bEnv.data?.list)) {
          setBans(bEnv.data.list);
        }
      }
      setError('');
      setLastUpdated(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } catch {
      setError('监控接口暂时不可达，请稍后重试');
    } finally {
      setLoading(false);
    }
  }, []);

  const submitBanAction = useCallback(async () => {
    if (!banModal) return;
    const token = localStorage.getItem('admin_token') || '';
    if (!token) {
      setError('UNAUTHORIZED');
      return;
    }
    const targetIp = (banModal.ip || '').trim();
    if (!targetIp) {
      setBanMsg({ type: 'err', text: '请输入要封禁的 IP 地址' });
      return;
    }
    setBanSubmitting(true);
    try {
      const resp =
        banModal.mode === 'ban'
          ? await fetch('/api/v1/monitor/bans', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({ ip: targetIp, reason: (banModal.reason || '').trim() }),
            })
          : await fetch(`/api/v1/monitor/bans/${encodeURIComponent(targetIp)}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });
      const env = await resp.json().catch(() => ({}));
      if (!resp.ok || env.code !== 0) {
        setBanMsg({ type: 'err', text: env.message || `操作失败（HTTP ${resp.status}）` });
      } else {
        setBanMsg({
          type: 'ok',
          text: banModal.mode === 'ban' ? `已封禁 IP：${targetIp}（Nginx 已生效）` : `已解封 IP：${targetIp}`,
        });
        setBanModal(null);
        await load();
      }
    } catch {
      setBanMsg({ type: 'err', text: '网络异常，封禁操作未完成' });
    } finally {
      setBanSubmitting(false);
    }
  }, [banModal, load]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const id = window.setInterval(load, 15000);
    return () => window.clearInterval(id);
  }, [autoRefresh, load]);

  if (error === 'UNAUTHORIZED') {
    return (
      <div className="admin-empty">
        <div className="admin-empty__card">
          <h2>请先登录管理员账号</h2>
          <p>监控大屏需要管理员身份验证（复用身份权限登录态）。登录后再返回即可查看实时服务器与调用指标。</p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
            <a href="/auth" onClick={(e) => onNavigate(e, '/auth')} className="admin-primary-btn">
              前往身份权限登录
            </a>
          </div>
        </div>
      </div>
    );
  }

  const sys = data?.system;
  const tr = data?.traffic;
  const svc = data?.services;
  const totalStatus = Math.max(
    1,
    (tr?.status?.ok_2xx || 0) + (tr?.status?.err_4xx || 0) + (tr?.status?.err_5xx || 0) + (tr?.status?.other || 0),
  );

  return (
    <div className="mon-page">
      <div className="mon-head">
        <div>
          <h1 className="mon-title">监控大屏</h1>
          <p className="mon-desc">
            宿主机资源、微服务健康与今日公网访问增量统计（游标读末尾，近零磁盘 IO）。
          </p>
        </div>
        <div className="mon-actions">
          {lastUpdated && <span className="mon-updated">更新于 {lastUpdated}</span>}
          <button
            type="button"
            className={`mon-btn ${autoRefresh ? 'is-active' : ''}`}
            onClick={() => setAutoRefresh((v) => !v)}
          >
            {autoRefresh ? '自动刷新 15s' : '已暂停'}
          </button>
          <button type="button" className="mon-btn is-primary" onClick={load} disabled={loading}>
            立即刷新
          </button>
        </div>
      </div>

      {error && <div className="mon-alert">{error}</div>}

      {/* 1. 核心 KPI 行 */}
      <div className="mon-kpi-grid">
        <div className="mon-kpi">
          <span className="mon-kpi__label">今日总请求</span>
          <strong>{tr ? tr.total_requests.toLocaleString() : '—'}</strong>
          <small>API 请求 {tr ? tr.api_requests.toLocaleString() : '—'} 次 · 流量 {fmtBytes(tr?.bytes_sent)}</small>
        </div>
        <div className="mon-kpi">
          <span className="mon-kpi__label">今日独立 IP</span>
          <strong>{tr ? tr.unique_ips.toLocaleString() : '—'}</strong>
          <small className={tr?.suspicious_ips ? 'is-warn' : ''}>
            疑似扫描 IP {tr ? tr.suspicious_ips : '—'} 个
          </small>
        </div>
        <div className="mon-kpi">
          <span className="mon-kpi__label">在线微服务</span>
          <strong className="is-ok">
            {svc ? `${svc.online} / ${svc.total}` : '—'}
          </strong>
          <small>VPS 本机 systemd /healthz</small>
        </div>
        <div className="mon-kpi">
          <span className="mon-kpi__label">系统运行时间</span>
          <strong>{fmtUptime(sys?.uptime_seconds)}</strong>
          <small>
            负载 {sys ? `${sys.load['1m'].toFixed(2)} / ${sys.load['5m'].toFixed(2)} / ${sys.load['15m'].toFixed(2)}` : '—'}
          </small>
        </div>
      </div>

      {/* 2. 服务器资源指标 */}
      <section className="mon-panel">
        <div className="mon-panel__head">
          <h2>服务器资源指标</h2>
          <span>{sys ? `${sys.cpu_cores} vCPU` : '采样中…'}</span>
        </div>
        <div className="mon-gauge-grid">
          <GaugeCard
            label="CPU 使用率"
            percent={sys?.cpu_percent}
            detail={sys ? `Load 1m: ${sys.load['1m'].toFixed(2)}（${sys.cpu_cores} 核）` : '—'}
          />
          <GaugeCard
            label="内存使用率"
            percent={sys?.mem_percent}
            detail={sys ? `${fmtBytes(sys.mem_used_bytes)} / ${fmtBytes(sys.mem_total_bytes)}` : '—'}
          />
          <GaugeCard
            label="系统盘使用率"
            percent={sys?.disk_percent}
            detail={sys ? `${fmtBytes(sys.disk_used_bytes)} / ${fmtBytes(sys.disk_total_bytes)}` : '—'}
          />
        </div>
      </section>

      {/* 3. 调用趋势 + 状态码分布 */}
      <div className="mon-row-2">
        <section className="mon-panel">
          <div className="mon-panel__head">
            <h2>今日 24 小时调用趋势</h2>
            <span>{tr?.day || ''}</span>
          </div>
          <div className="mon-panel__body">
            {tr ? <HourlyChart series={tr.hourly} /> : <div className="mon-empty">加载中…</div>}
          </div>
        </section>

        <section className="mon-panel">
          <div className="mon-panel__head">
            <h2>HTTP 状态分布</h2>
            <span>含 chat / admin</span>
          </div>
          <div className="mon-panel__body mon-status-list">
            {[
              { label: '2xx 成功', val: tr?.status?.ok_2xx || 0, cls: 'is-ok' },
              { label: '4xx 客户端/拦截', val: tr?.status?.err_4xx || 0, cls: 'is-warn' },
              { label: '5xx 服务端异常', val: tr?.status?.err_5xx || 0, cls: 'is-danger' },
              { label: '其他（3xx 等）', val: tr?.status?.other || 0, cls: 'is-muted' },
            ].map((item) => (
              <div key={item.label} className="mon-status-row">
                <div className="mon-status-row__head">
                  <span>{item.label}</span>
                  <strong>{item.val.toLocaleString()}</strong>
                </div>
                <div className="mon-bar">
                  <div
                    className={`mon-bar__fill ${item.cls}`}
                    style={{ width: `${Math.round((item.val / totalStatus) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* 4. Top 来源 IP + Top 接口路径 */}
      <div className="mon-row-2">
        <section className="mon-panel">
          <div className="mon-panel__head">
            <h2>Top 10 来源 IP</h2>
            <span>自动识别 .env / 后台扫描</span>
          </div>
          <div className="mon-table-wrap">
            <table className="mon-table">
              <thead>
                <tr>
                  <th>IP 地址</th>
                  <th>站点</th>
                  <th>请求数</th>
                  <th>4xx/5xx</th>
                  <th>最近时间</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {(tr?.top_ips || []).length === 0 ? (
                  <tr>
                    <td colSpan={6} className="mon-td-empty">暂无访问记录</td>
                  </tr>
                ) : (
                  tr.top_ips.map((row) => (
                    <tr key={row.ip}>
                      <td className="mon-mono">
                        {row.ip}
                        {row.suspicious && <span className="mon-tag-warn">扫描</span>}
                        {row.banned && <span className="mon-tag-danger">已封禁</span>}
                      </td>
                      <td>{row.sites.join(', ')}</td>
                      <td><strong>{row.count}</strong></td>
                      <td className={row.errors > 0 ? 'is-warn-text' : ''}>{row.errors}</td>
                      <td className="mon-mono">{row.last_seen}</td>
                      <td style={{ textAlign: 'right' }}>
                        {row.banned ? (
                          <button
                            type="button"
                            className="mon-btn mon-btn--ghost"
                            onClick={() => setBanModal({ mode: 'unban', ip: row.ip, reason: '' })}
                          >
                            解封
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="mon-btn mon-btn--danger"
                            onClick={() =>
                              setBanModal({
                                mode: 'ban',
                                ip: row.ip,
                                reason: row.suspicious ? '监控识别疑似扫描行为' : '异常流量手动封禁',
                              })
                            }
                          >
                            封禁
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mon-panel">
          <div className="mon-panel__head">
            <h2>Top 10 请求路径</h2>
            <span>已归一化长 ID</span>
          </div>
          <div className="mon-table-wrap">
            <table className="mon-table">
              <thead>
                <tr>
                  <th>路径</th>
                  <th style={{ textAlign: 'right' }}>次数</th>
                </tr>
              </thead>
              <tbody>
                {(tr?.top_paths || []).length === 0 ? (
                  <tr>
                    <td colSpan={2} className="mon-td-empty">暂无访问记录</td>
                  </tr>
                ) : (
                  tr.top_paths.map((row) => (
                    <tr key={row.path}>
                      <td className="mon-mono mon-path">{row.path}</td>
                      <td style={{ textAlign: 'right' }}><strong>{row.count}</strong></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* 5. 已封禁 IP 黑名单 */}
      <section className="mon-panel">
        <div className="mon-panel__head">
          <h2>已封禁 IP 黑名单（{bans.length}）</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span>Nginx 80/443 生效，不影响 SSH</span>
            <button
              type="button"
              className="mon-btn mon-btn--danger"
              onClick={() => setBanModal({ mode: 'ban', ip: '', reason: '' })}
            >
              手动封禁 IP
            </button>
          </div>
        </div>
        {banMsg && (
          <div className={`mon-ban-alert ${banMsg.type === 'ok' ? 'is-ok' : 'is-err'}`}>
            <span>{banMsg.text}</span>
            <button type="button" className="mon-btn mon-btn--ghost" onClick={() => setBanMsg(null)}>关闭</button>
          </div>
        )}
        <div className="mon-table-wrap">
          <table className="mon-table">
            <thead>
              <tr>
                <th>IP 地址</th>
                <th>原因</th>
                <th>操作人</th>
                <th>封禁时间</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {bans.length === 0 ? (
                <tr>
                  <td colSpan={5} className="mon-td-empty">当前没有已封禁 IP</td>
                </tr>
              ) : (
                bans.map((b) => (
                  <tr key={b.ip}>
                    <td className="mon-mono">{b.ip}</td>
                    <td>{b.reason || '-'}</td>
                    <td>{b.banned_by || '-'}</td>
                    <td className="mon-mono">{b.banned_at || '-'}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="mon-btn mon-btn--ghost"
                        onClick={() => setBanModal({ mode: 'unban', ip: b.ip, reason: '' })}
                      >
                        解封
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 6. 微服务健康矩阵 */}
      <section className="mon-panel">
        <div className="mon-panel__head">
          <h2>微服务健康矩阵</h2>
          <span>实时探测 /healthz（1.5s 超时）</span>
        </div>
        <div className="mon-svc-grid">
          {(svc?.items || []).map((item) => (
            <div key={item.name} className={`mon-svc-card ${item.healthy ? 'is-ok' : 'is-danger'}`}>
              <div className="mon-svc-card__top">
                <span className="mon-svc-card__name">{item.label}</span>
                <span className={`mon-dot ${item.healthy ? 'is-ok' : 'is-danger'}`} />
              </div>
              <div className="mon-svc-card__meta">
                <code>:{item.port}</code>
                <span>{item.healthy ? `${item.latency_ms} ms` : '异常'}</span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 封禁 / 解封确认弹窗 */}
      {banModal && (
        <div className="mon-modal-mask" onClick={() => !banSubmitting && setBanModal(null)}>
          <div className="mon-modal" onClick={(e) => e.stopPropagation()}>
            <h3>{banModal.mode === 'ban' ? '封禁来源 IP' : '解封来源 IP'}</h3>
            <p className="mon-modal__desc">
              {banModal.mode === 'ban'
                ? '封禁后 Nginx 将立即拒绝该 IP 访问 80/443（不影响 SSH 22 端口），系统自动阻止封禁内网与当前管理端自身 IP。'
                : `确认将 ${banModal.ip} 从 Nginx 黑名单中移除并立即恢复访问吗？`}
            </p>
            <div className="mon-modal__field">
              <label>IP 地址</label>
              <input
                className="mon-input mon-mono"
                value={banModal.ip}
                disabled={banModal.mode === 'unban' || banSubmitting}
                placeholder="例如：1.2.3.4"
                onChange={(e) => setBanModal({ ...banModal, ip: e.target.value })}
              />
            </div>
            {banModal.mode === 'ban' && (
              <div className="mon-modal__field">
                <label>封禁原因</label>
                <input
                  className="mon-input"
                  value={banModal.reason}
                  disabled={banSubmitting}
                  placeholder="例如：高频扫描 .env"
                  onChange={(e) => setBanModal({ ...banModal, reason: e.target.value })}
                />
              </div>
            )}
            <div className="mon-modal__actions">
              <button
                type="button"
                className="mon-btn mon-btn--ghost"
                disabled={banSubmitting}
                onClick={() => setBanModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={`mon-btn ${banModal.mode === 'ban' ? 'mon-btn--danger-solid' : 'mon-btn--primary'}`}
                disabled={banSubmitting}
                onClick={submitBanAction}
              >
                {banSubmitting ? '执行中…' : banModal.mode === 'ban' ? '确认封禁' : '确认解封'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
