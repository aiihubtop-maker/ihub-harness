// 页面骨架：标题区（标题 + 说明 + 操作）加内容区。管理页不再用 Card 标题栏，
// 让页面标题、说明与数据面板形成固定层级。

export default function PageShell({ title, description, actions, children }) {
  return (
    <section className="page">
      <header className="page-head">
        <div>
          <h1 className="page-title">{title}</h1>
          {description ? <p className="page-desc">{description}</p> : null}
        </div>
        {actions ? <div className="page-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  );
}

export function Panel({ title, actions, toolbar, children }) {
  return (
    <div className="panel">
      {title ? (
        <div className="panel-head">
          <h2 className="panel-title">{title}</h2>
          {actions ? <div className="page-actions">{actions}</div> : null}
        </div>
      ) : null}
      {toolbar ? <div className="panel-toolbar">{toolbar}</div> : null}
      {children}
    </div>
  );
}
