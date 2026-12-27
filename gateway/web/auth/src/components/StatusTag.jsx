// 表格里的小型展示件：状态、枚举标签、等宽 ID。
// 状态只用四种语义色（正常 / 待处理 / 危险 / 中性），不引入装饰性配色。

const TONE_CLASS = {
  ok: 'status-ok',
  warn: 'status-warn',
  danger: 'status-danger',
  idle: 'status-idle',
};

export function StatusTag({ tone = 'idle', children }) {
  return (
    <span className={`status ${TONE_CLASS[tone] || TONE_CLASS.idle}`}>
      <span className="status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

export function RoleTag({ value }) {
  const tone = value === 'platform_admin' ? 'platform' : value === 'admin' ? 'admin' : '';
  return <span className={`role-tag ${tone ? `role-tag-${tone}` : ''}`}>{value}</span>;
}

// 项目加入策略决定自助注册能否进入：allow 直接通过，approval 进待审批，deny 只允许管理员授权。
const POLICY = {
  allow: { tone: 'ok', label: '自由加入' },
  approval: { tone: 'warn', label: '需审批' },
  deny: { tone: 'danger', label: '禁止自助' },
};

export function PolicyTag({ value }) {
  const policy = POLICY[value] || { tone: '', label: value || '-' };
  return <span className={`role-tag ${policy.tone ? `role-tag-${policy.tone}` : ''}`}>{policy.label}</span>;
}

export function MonoText({ children, title }) {
  return (
    <span className="mono" title={title}>
      {children}
    </span>
  );
}
