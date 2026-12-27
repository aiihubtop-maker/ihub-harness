import { useCallback, useEffect, useMemo, useState } from 'react';
import { CopyOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  DatePicker,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Typography,
} from 'antd';
import { admin } from '../api/auth.js';
import { useAuth } from '../auth/AuthContext.jsx';
import ErrorAlert from '../components/ErrorAlert.jsx';
import FilterBar, { FilterField } from '../components/FilterBar.jsx';
import PageShell, { Panel } from '../components/PageShell.jsx';
import { MonoText, StatusTag } from '../components/StatusTag.jsx';
import { copyText } from '../utils/clipboard.js';
import { formatTime, isExpired } from '../utils/format.js';

const { RangePicker } = DatePicker;

// 状态筛选项，口径必须与表格「状态」列一致：吊销优先，其次过期，否则有效。
const STATUS_OPTIONS = [
  { label: '有效', value: 'valid' },
  { label: '已过期', value: 'expired' },
  { label: '已吊销', value: 'revoked' },
];

function keyStatus(record) {
  if (record.revoked) return 'revoked';
  if (isExpired(record.expires_at)) return 'expired';
  return 'valid';
}

function toTimestamp(value) {
  if (!value) return null;
  const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  const ts = date.getTime();
  return Number.isNaN(ts) ? null : ts;
}

export default function ApiKeysPage() {
  const { token } = useAuth();
  const { message } = App.useApp();
  const [allItems, setAllItems] = useState([]);
  // 用户 ID 是服务端过滤：输入值与已生效值分开，只有回车 / 点搜索 / 清空才重新请求。
  const [userInput, setUserInput] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  const [expiryRange, setExpiryRange] = useState(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [issued, setIssued] = useState(null);
  const [saving, setSaving] = useState(false);
  const [createForm] = Form.useForm();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { data } = await admin.listApiKeys({ token, userId: userFilter });
      setAllItems(data?.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [token, userFilter]);

  useEffect(() => {
    load();
  }, [load, reloadToken]);

  const filteredItems = useMemo(() => {
    const keywordLower = keyword.trim().toLowerCase();
    const [start, end] = expiryRange || [];
    return allItems.filter((record) => {
      if (statusFilter && keyStatus(record) !== statusFilter) return false;
      if (keywordLower && !String(record.key_id || '').toLowerCase().includes(keywordLower)) return false;
      if (start && end) {
        const ts = toTimestamp(record.expires_at);
        if (ts === null) return false;
        if (ts < start.valueOf() || ts > end.valueOf()) return false;
      }
      return true;
    });
  }, [allItems, statusFilter, keyword, expiryRange]);

  function resetFilters() {
    setUserInput('');
    setUserFilter('');
    setStatusFilter('');
    setKeyword('');
    setExpiryRange(null);
    setReloadToken((n) => n + 1);
  }

  async function handleCreate(values) {
    setSaving(true);
    try {
      const { data } = await admin.createApiKey({
        token,
        userId: values.user_id,
        ttlDays: values.ttl_days,
      });
      setCreateOpen(false);
      createForm.resetFields();
      setIssued(data);
      await load();
    } catch (err) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function revoke(record) {
    try {
      await admin.revokeApiKey({ token, id: record.key_id });
      message.success('已吊销');
      await load();
    } catch (err) {
      message.error(err.message);
    }
  }

  async function handleCopy(text) {
    try {
      await copyText(text);
      message.success('已复制到剪贴板');
    } catch {
      message.error('复制失败，请手动选择复制');
    }
  }

  const columns = [
    { title: 'Key ID', dataIndex: 'key_id', width: 210, ellipsis: true, render: (value) => <MonoText title={value}>{value}</MonoText> },
    { title: '用户', dataIndex: 'user_id', ellipsis: true, render: (value) => <MonoText title={value}>{value}</MonoText> },
    {
      title: '状态',
      key: 'status',
      width: 110,
      render: (_, record) => {
        if (record.revoked) return <StatusTag tone="danger">已吊销</StatusTag>;
        if (isExpired(record.expires_at)) return <StatusTag tone="warn">已过期</StatusTag>;
        return <StatusTag tone="ok">有效</StatusTag>;
      },
    },
    { title: '创建时间', dataIndex: 'created_at', width: 190, render: (value) => <MonoText>{formatTime(value)}</MonoText> },
    {
      title: '过期时间',
      dataIndex: 'expires_at',
      width: 190,
      render: (value) => (value ? <MonoText>{formatTime(value)}</MonoText> : '不过期'),
    },
    {
      title: '操作',
      key: 'actions',
      width: 90,
      fixed: 'right',
      render: (_, record) =>
        record.revoked ? (
          <Typography.Text type="secondary">—</Typography.Text>
        ) : (
          <Popconfirm
            title="吊销该 API Key？"
            description="吊销后 Gateway 缓存同步失效，使用该 Key 的调用立即被拒。"
            okText="吊销"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => revoke(record)}
          >
            <Button type="link" size="small" danger>
              吊销
            </Button>
          </Popconfirm>
        ),
    },
  ];

  return (
    <PageShell
      title="API Key"
      description="个人凭据，签发时明文只显示一次；吊销后使用该 Key 的调用立即被拒。"
      actions={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            签发 Key
          </Button>
        </Space>
      }
    >
      <Panel
        toolbar={
          <FilterBar onReset={resetFilters}>
            <FilterField label="用户 ID">
              <Input.Search
                allowClear
                style={{ width: 260 }}
                placeholder="按用户 ID 过滤，回车生效"
                value={userInput}
                onChange={(e) => setUserInput(e.target.value)}
                onSearch={(value) => setUserFilter(value.trim())}
              />
            </FilterField>
            <FilterField label="状态">
              <Select
                allowClear
                style={{ width: 140 }}
                placeholder="全部状态"
                value={statusFilter || undefined}
                options={STATUS_OPTIONS}
                onChange={(value) => setStatusFilter(value || '')}
              />
            </FilterField>
            <FilterField label="关键词">
              <Input.Search
                allowClear
                style={{ width: 220 }}
                placeholder="搜索 Key ID"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onSearch={(value) => setKeyword(value.trim())}
              />
            </FilterField>
            <FilterField label="过期时间">
              <RangePicker
                style={{ width: 240 }}
                value={expiryRange}
                onChange={(dates) => setExpiryRange(dates || null)}
                placeholder={['开始日期', '结束日期']}
              />
            </FilterField>
          </FilterBar>
        }
      >
        {error ? (
          <div className="panel-alert">
            <ErrorAlert error={error} />
          </div>
        ) : null}
        <Table
          rowKey="key_id"
          size="middle"
          loading={loading}
          columns={columns}
          dataSource={filteredItems}
          scroll={{ x: 1000 }}
          locale={{ emptyText: allItems.length === 0 ? '暂无 API Key' : '没有符合条件的 API Key' }}
          pagination={{ pageSize: 10, showSizeChanger: true, showTotal: (total) => `共 ${total} 条` }}
        />
      </Panel>

      <Modal
        title="签发 API Key"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        confirmLoading={saving}
        okText="签发"
        cancelText="取消"
        forceRender
      >
        <Form form={createForm} layout="vertical" onFinish={handleCreate} initialValues={{ ttl_days: 0 }}>
          <Form.Item label="用户 ID" name="user_id" rules={[{ required: true, message: '请输入用户 ID' }]}>
            <Input placeholder="目标用户的 user_id" />
          </Form.Item>
          <Form.Item label="有效期（天）" name="ttl_days" extra="0 表示不过期">
            <InputNumber min={0} max={3650} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="API Key 已签发"
        open={Boolean(issued)}
        maskClosable={false}
        keyboard={false}
        closable={false}
        onCancel={() => setIssued(null)}
        footer={[
          <Button key="copy" icon={<CopyOutlined />} onClick={() => handleCopy(issued?.api_key || '')}>
            复制
          </Button>,
          <Button key="close" type="primary" onClick={() => setIssued(null)}>
            我已保存
          </Button>,
        ]}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="明文仅此一次显示"
          description="关闭后无法再次查看，请立即复制并妥善保管。服务端只保存哈希。"
        />
        <div className="key-secret">{issued?.api_key}</div>
        <Typography.Paragraph type="secondary" style={{ marginTop: 12, marginBottom: 0 }}>
          Key ID：{issued?.key_id} · 用户：{issued?.user_id}
          {issued?.expires_at ? ` · 过期：${formatTime(issued.expires_at)}` : ' · 不过期'}
        </Typography.Paragraph>
      </Modal>
    </PageShell>
  );
}
