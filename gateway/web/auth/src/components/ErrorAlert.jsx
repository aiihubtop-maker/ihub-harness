import { Alert, Typography } from 'antd';

// 统一错误展示：中文错误码文案 + request_id，便于与后端日志对账。
export default function ErrorAlert({ error, onClose }) {
  if (!error) return null;
  return (
    <Alert
      type="error"
      showIcon
      closable={Boolean(onClose)}
      onClose={onClose}
      message={error.message || '请求失败'}
      description={
        error.requestId ? (
          <Typography.Text type="secondary" className="request-id">
            request_id: {error.requestId}
          </Typography.Text>
        ) : null
      }
      style={{ marginBottom: 16 }}
    />
  );
}
