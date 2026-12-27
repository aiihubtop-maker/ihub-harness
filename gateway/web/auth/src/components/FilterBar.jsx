import { ReloadOutlined } from '@ant-design/icons';
import { Button } from 'antd';

// 筛选条：管理页顶部的过滤控件统一排布。
// 筛选项与筛选逻辑由各页面自己持有，这里只负责外观、语义和「重置」入口，
// 避免三个管理页各写一套排版。
export default function FilterBar({ onReset, children }) {
  return (
    <div className="filter-bar">
      <div className="filter-fields">{children}</div>
      {onReset ? (
        <Button type="link" size="small" icon={<ReloadOutlined />} onClick={onReset}>
          重置筛选
        </Button>
      ) : null}
    </div>
  );
}

// 单个筛选项：标签在上、控件在下，窄屏时整条换行。
export function FilterField({ label, children }) {
  return (
    <div className="filter-field">
      <span className="filter-label">{label}</span>
      <div className="filter-control">{children}</div>
    </div>
  );
}
