import { useCallback, useEffect, useState } from 'react';
import { App, Button, Form, Input, Modal, Select, Space, Table, Tag, Tabs, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  createPolicy, deletePolicy, getGrants, getPolicies, setGrant,
  type Grant, type Policy,
} from '@/services/identity';
import { getErrorMessage } from '@/utils/error';

/** 策略配置 + 精确授权：默认拒绝、显式 deny 优先、allow 并集。 */
export default function Policies() {
  const { message } = App.useApp();
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [loading, setLoading] = useState(false);
  const [form] = Form.useForm();
  const [createOpen, setCreateOpen] = useState(false);
  const [grantForm] = Form.useForm();
  const [grantOpen, setGrantOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setPolicies(await getPolicies());
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);
  useEffect(() => { void load(); }, [load]);

  const handleCreate = useCallback(async () => {
    try {
      const v = await form.validateFields();
      const actions = String(v.actions).split(',').map((s: string) => s.trim()).filter(Boolean);
      await createPolicy({
        name: v.name,
        effect: v.effect,
        actions,
        resourceType: v.resourceType,
        match: { type: 'attribute', expression: v.expression },
        enabled: true,
        ...(v.conditionLeft !== undefined && v.conditionLeft !== ''
          ? { condition: { left: v.conditionLeft, op: v.conditionOp ?? 'eq', right: v.conditionRight } }
          : {}),
      });
      message.success('策略已创建');
      setCreateOpen(false);
      form.resetFields();
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [form, load, message]);

  const handleDelete = useCallback(async (id: string) => {
    try {
      await deletePolicy(id);
      message.success('已删除');
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [load, message]);

  const handleGrant = useCallback(async () => {
    try {
      const v = await grantForm.validateFields();
      await setGrant({
        resourceId: v.resourceId, subjectId: v.subjectId,
        effect: v.effect,
        ...(v.expiresAt !== undefined && v.expiresAt !== '' ? { expiresAt: v.expiresAt } : {}),
      });
      message.success('精确授权已设置（存在权限服务，不写入业务数据）');
      setGrantOpen(false);
      grantForm.resetFields();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [grantForm, message]);

  const policyColumns: ColumnsType<Policy> = [
    { title: '名称', dataIndex: 'name', key: 'name' },
    {
      title: '效果', dataIndex: 'effect', key: 'effect', width: 90,
      render: (e: Policy['effect']) => (
        <Tag color={e === 'deny' ? 'red' : 'green'}>{e === 'deny' ? '拒绝' : '允许'}</Tag>
      ),
    },
    {
      title: '动作', dataIndex: 'actions', key: 'actions',
      render: (a: string[]) => a.join(', '),
    },
    { title: '资源类型', dataIndex: 'resourceType', key: 'resourceType', width: 120 },
    {
      title: '匹配', dataIndex: 'match', key: 'match',
      render: (m: Policy['match']) => (
        <Typography.Text code>{m.type}: {String(m.expression)}</Typography.Text>
      ),
    },
    {
      title: '操作', key: 'ops', width: 90,
      render: (_, p) => (
        <Button size="small" danger onClick={() => void handleDelete(p.id)}>删除</Button>
      ),
    },
  ];

  return (
    <div style={{ padding: 24 }}>
      <Typography.Title level={4}>权限策略</Typography.Title>
      <Typography.Paragraph type="secondary">
        默认拒绝未显式允许的请求；任何显式 deny 一票否决。策略按规则定义，不随业务数据量增长。
      </Typography.Paragraph>
      <Tabs items={[
        {
          key: 'policies',
          label: '策略集',
          children: (
            <>
              <Space style={{ marginBottom: 16 }}>
                <Button type="primary" onClick={() => setCreateOpen(true)}>新建策略</Button>
                <Button onClick={() => void load()}>刷新</Button>
              </Space>
              <Table rowKey="id" columns={policyColumns} dataSource={policies} loading={loading} pagination={false} />
            </>
          ),
        },
        {
          key: 'grants',
          label: '精确授权',
          children: (
            <>
              <Typography.Paragraph type="secondary">
                精确授权是逃生通道，按 (资源, 主体) 记录例外，不写入业务数据表。
              </Typography.Paragraph>
              <Button type="primary" style={{ marginBottom: 16 }} onClick={() => setGrantOpen(true)}>
                设置精确授权
              </Button>
            </>
          ),
        },
      ]} />

      <Modal title="新建策略" open={createOpen} onOk={() => void handleCreate()}
        onCancel={() => setCreateOpen(false)} destroyOnClose width={640}>
        <Form form={form} layout="vertical" initialValues={{ effect: 'allow' }}>
          <Form.Item name="name" label="名称" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="effect" label="效果" rules={[{ required: true }]}>
            <Select options={[{ label: '允许 allow', value: 'allow' }, { label: '拒绝 deny', value: 'deny' }]} />
          </Form.Item>
          <Form.Item name="actions" label="动作（逗号分隔，如 requirement:read,team:maintain-members）"
            rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="resourceType" label="资源类型（如 team / requirement）" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item name="expression" label="匹配表达式（如 space in subject.qualifications）">
            <Input />
          </Form.Item>
          <Form.Item name="conditionLeft" label="条件左值（可选，如 ${resource.sensitivity}）"><Input /></Form.Item>
          <Form.Item name="conditionOp" label="条件比较符"><Select options={[
            { label: '等于', value: 'eq' }, { label: '不等于', value: 'ne' },
            { label: '属于', value: 'in' }, { label: '不属于', value: 'notIn' },
          ]} /></Form.Item>
          <Form.Item name="conditionRight" label="条件右值"><Input /></Form.Item>
        </Form>
      </Modal>

      <Modal title="设置精确授权" open={grantOpen} onOk={() => void handleGrant()}
        onCancel={() => setGrantOpen(false)} destroyOnClose>
        <Form form={grantForm} layout="vertical" initialValues={{ effect: 'allow' }}>
          <Form.Item name="resourceId" label="资源 ID" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="subjectId" label="主体 ID" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="effect" label="效果">
            <Select options={[{ label: '允许', value: 'allow' }, { label: '拒绝', value: 'deny' }]} />
          </Form.Item>
          <Form.Item name="expiresAt" label="有效期（ISO 日期，留空=长期）"><Input /></Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
