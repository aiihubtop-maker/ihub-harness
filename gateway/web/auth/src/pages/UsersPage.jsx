import { useCallback, useEffect, useMemo, useState } from 'react';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { App, Button, DatePicker, Form, Input, Modal, Popconfirm, Select, Space, Switch, Table, Typography } from 'antd';
import { admin } from '../api/auth.js';
import { useAuth } from '../auth/AuthContext.jsx';
import ErrorAlert from '../components/ErrorAlert.jsx';
import FilterBar, { FilterField } from '../components/FilterBar.jsx';
import PageShell, { Panel } from '../components/PageShell.jsx';
import { MonoText, RoleTag, StatusTag } from '../components/StatusTag.jsx';
import { formatTime } from '../utils/format.js';

const BASE_ROLES = ['user', 'admin', 'manager'];

const { RangePicker } = DatePicker;

// 状态筛选取值对应用户行的 disabled 布尔字段。
const STATUS_OPTIONS = [
  { label: '正常', value: 'enabled' },
  { label: '已禁用', value: 'disabled' },
];

function renderTags(list) {
  if (!Array.isArray(list) || list.length === 0) return <Typography.Text type="secondary">-</Typography.Text>;
  return list.map((item) => <RoleTag key={item} value={item} />);
}

export default function UsersPage() {
  const { token, isPlatformAdmin } = useAuth();
  const { message } = App.useApp();
  const [allItems, setAllItems] = useState([]);
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  // 注册时间：rangeDraft 是选择器当前展示值，rangeFilter 才是真正生效的区间。
  const [rangeDraft, setRangeDraft] = useState(null);
  const [rangeFilter, setRangeFilter] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const [createForm] = Form.useForm();
  const [editForm] = Form.useForm();

  const roleOptions = useMemo(
    () => (isPlatformAdmin ? [...BASE_ROLES, 'platform_admin'] : BASE_ROLES).map((r) => ({ label: r, value: r })),
    [isPlatformAdmin],
  );

  const filteredItems = useMemo(() => {
    const keywordText = keyword.trim().toLowerCase();
    const [start, end] = rangeFilter || [];
    const startAt = start ? start.startOf('day').valueOf() : null;
    const endAt = end ? end.endOf('day').valueOf() : null;
    return allItems.filter((item) => {
      if (roleFilter && !(item.roles || []).includes(roleFilter)) return false;
      if (statusFilter === 'disabled' && !item.disabled) return false;
      if (statusFilter === 'enabled' && item.disabled) return false;
      if (keywordText) {
        const haystack = [item.username, item.email, item.user_id].filter(Boolean).join(' ').toLowerCase();
        if (!haystack.includes(keywordText)) return false;
      }
      if (startAt !== null || endAt !== null) {
        const createdAt = new Date(item.created_at).getTime();
        if (Number.isNaN(createdAt)) return false;
        if (startAt !== null && createdAt < startAt) return false;
        if (endAt !== null && createdAt > endAt) return false;
      }
      return true;
    });
  }, [allItems, roleFilter, statusFilter, keyword, rangeFilter]);

  function handleResetFilters() {
    setRoleFilter('');
    setStatusFilter('');
    setKeyword('');
    setRangeDraft(null);
    setRangeFilter(null);
  }

  function handleRangeChange(dates) {
    const complete = Boolean(dates && dates[0] && dates[1]);
    setRangeFilter(complete ? dates : null);
    if (!complete) setRangeDraft(null);
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { data } = await admin.listUsers({ token });
      setAllItems(data?.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (editing) {
      editForm.setFieldsValue({
        features: editing.features || [],
        roles: editing.roles || [],
        disabled: editing.disabled,
      });
    }
  }, [editing, editForm]);

  async function handleCreate(values) {
    setSaving(true);
    try {
      await admin.createUser({
        token,
        username: values.username,
        email: values.email,
        password: values.password,
        roles: values.roles?.length ? values.roles : ['user'],
      });
      message.success('用户已创建');
      setCreateOpen(false);
      createForm.resetFields();
      await load();
    } catch (err) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleEdit(values) {
    setSaving(true);
    try {
      await admin.updateUser({
        token,
        id: editing.user_id,
        roles: values.roles,
        features: values.features || [],
        disabled: values.disabled,
      });
      message.success('已保存');
      setEditing(null);
      await load();
    } catch (err) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function toggleDisabled(record) {
    try {
      await admin.updateUser({ token, id: record.user_id, disabled: !record.disabled });
      message.success(record.disabled ? '用户已启用' : '用户已禁用');
      await load();
    } catch (err) {
      message.error(err.message);
    }
  }

  const columns = [
    { title: '用户 ID', dataIndex: 'user_id', width: 210, ellipsis: true, render: (value) => <MonoText title={value}>{value}</MonoText> },
    { title: '用户名', dataIndex: 'username' },
    { title: '邮箱', dataIndex: 'email', ellipsis: true },
    { title: '角色', dataIndex: 'roles', render: renderTags },
    {
      title: '状态',
      dataIndex: 'disabled',
      width: 100,
      render: (disabled) => (disabled ? <StatusTag tone="danger">已禁用</StatusTag> : <StatusTag tone="ok">正常</StatusTag>),
    },
    { title: '创建时间', dataIndex: 'created_at', width: 190, render: (value) => <MonoText>{formatTime(value)}</MonoText> },
    {
      title: '操作',
      key: 'actions',
      width: 130,
      fixed: 'right',
      render: (_, record) => (
        <Space>
          <Button type="link" size="small" onClick={() => setEditing(record)}>
            编辑
          </Button>
          <Popconfirm
            title={record.disabled ? '启用该用户？' : '禁用该用户？'}
            description={record.disabled ? '启用后可重新登录。' : '禁用后其会话与 API Key 立即失效。'}
            okText={record.disabled ? '启用' : '禁用'}
            cancelText="取消"
            okButtonProps={{ danger: !record.disabled }}
            onConfirm={() => toggleDisabled(record)}
          >
            <Button type="link" size="small" danger={!record.disabled}>
              {record.disabled ? '启用' : '禁用'}
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <PageShell
      title="用户管理"
      description="账号、角色与启停；禁用会立即失效其会话与 API Key。"
      actions={
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            新建用户
          </Button>
        </Space>
      }
    >
      <Panel
        toolbar={
          <FilterBar onReset={handleResetFilters}>
            <FilterField label="角色">
              <Select
                allowClear
                style={{ width: 180 }}
                value={roleFilter || undefined}
                onChange={(value) => setRoleFilter(value || '')}
                options={roleOptions}
                placeholder="全部角色"
              />
            </FilterField>
            <FilterField label="状态">
              <Select
                allowClear
                style={{ width: 140 }}
                value={statusFilter || undefined}
                onChange={(value) => setStatusFilter(value || '')}
                options={STATUS_OPTIONS}
                placeholder="全部状态"
              />
            </FilterField>
            <FilterField label="关键词">
              <Input.Search
                allowClear
                style={{ width: 240 }}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onSearch={(value) => setKeyword(value ?? '')}
                placeholder="搜索用户名、邮箱或用户 ID"
              />
            </FilterField>
            <FilterField label="注册时间">
              <RangePicker
                value={rangeDraft}
                onChange={handleRangeChange}
                onCalendarChange={(dates) => setRangeDraft(dates)}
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
          rowKey="user_id"
          size="middle"
          loading={loading}
          columns={columns}
          dataSource={filteredItems}
          scroll={{ x: 1000 }}
          locale={{ emptyText: allItems.length === 0 ? '暂无用户' : '没有符合条件的用户' }}
          pagination={{ pageSize: 10, showSizeChanger: true, showTotal: () => `共 ${filteredItems.length} 条` }}
        />
      </Panel>

      <Modal
        title="新建用户"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        confirmLoading={saving}
        okText="创建"
        cancelText="取消"
        width={560}
        forceRender
      >
        <Form
          form={createForm}
          layout="vertical"
          onFinish={handleCreate}
          initialValues={{ roles: ['user'] }}
        >
          <Form.Item label="用户名" name="username" rules={[{ required: true, message: '请输入用户名' }, { max: 64 }]}>
            <Input placeholder="用户名" />
          </Form.Item>
          <Form.Item label="邮箱" name="email" rules={[{ required: true, message: '请输入邮箱' }, { type: 'email', message: '邮箱格式不正确' }]}>
            <Input placeholder="user@example.com" />
          </Form.Item>
          <Form.Item
            label="初始密码"
            name="password"
            rules={[{ required: true, message: '请输入初始密码' }, { min: 8, message: '至少 8 位' }, { max: 72, message: '不超过 72 位' }]}
          >
            <Input.Password placeholder="8～72 位" autoComplete="new-password" />
          </Form.Item>
          <Form.Item label="角色" name="roles" extra="非 platform_admin 不能授予 platform_admin">
            <Select mode="tags" options={roleOptions} placeholder="默认 user" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`编辑用户 ${editing?.username || ''}`}
        open={Boolean(editing)}
        onCancel={() => setEditing(null)}
        onOk={() => editForm.submit()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={560}
        forceRender
      >
        <Form form={editForm} layout="vertical" onFinish={handleEdit}>
          <Form.Item label="功能权限" name="features" extra="桌面本地工具需同时开启 Master">
            <Select
              mode="multiple"
              options={[
                { value: 'master_agent', label: 'Master' },
                { value: 'master_agent.desktop_tools', label: 'Desktop 本地工具' },
              ]}
            />
          </Form.Item>
          <Form.Item label="角色" name="roles">
            <Select mode="tags" options={roleOptions} placeholder="如 user" />
          </Form.Item>
          <Form.Item label="禁用" name="disabled" valuePropName="checked" extra="禁用后会话与 API Key 立即失效">
            <Switch />
          </Form.Item>
          <Typography.Text type="secondary">邮箱不支持通过管理端修改。</Typography.Text>
        </Form>
      </Modal>
    </PageShell>
  );
}
