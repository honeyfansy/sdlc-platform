import { useCallback, useEffect, useState } from 'react';
import { App, Button, Card, Form, Input, Modal, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import {
  createTemplate,
  getTemplates,
  type RequirementTemplate,
  type RequirementTemplateStage,
} from '@/services/org';
import { getErrorMessage } from '@/utils/error';
import { STAGE_IDS, stageLabel } from '@/utils/stages';

/**
 * 配置台：流程模板管理（org 的 RequirementTemplate ——「新建需求」下拉的数据源）。
 *
 * 边界（A1/B1 约定）：本页只管理 org 的 RequirementTemplate（GET/POST /api/v1/templates，
 * 阶段列表 + 审批/评审开关，不含人）。它是「新建需求」页选择模板下拉的数据源。
 * flow 的 FlowTemplate CRUD（ConfigService mergeAndLock/validate/publish，F-1004/F-1005，
 * 三层合并与版本化发布流转 draft → in-review → active → superseded）后端尚未暴露路由，
 * 待就绪后再接入 —— 本页不调用任何不存在的路由。
 */
interface TemplateFormValues {
  code: string;
  name: string;
  version?: string;
  stages?: { stageId?: string; approvalRequired?: boolean; reviewRequired?: boolean }[];
}

export default function Config() {
  const { message } = App.useApp();
  const [templates, setTemplates] = useState<RequirementTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm<TemplateFormValues>();

  const loadTemplates = useCallback(async () => {
    setLoading(true);
    try {
      setTemplates(await getTemplates());
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const openCreate = () => {
    form.resetFields();
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    let values: TemplateFormValues;
    try {
      values = (await form.validateFields()) as TemplateFormValues;
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    const stages = (values.stages ?? [])
      .filter((s) => s.stageId)
      .map<RequirementTemplateStage>((s) => ({
        stageId: s.stageId as string,
        approvalRequired: s.approvalRequired === true,
        reviewRequired: s.reviewRequired === true,
      }));
    if (stages.length === 0) {
      message.warning('至少添加一个阶段');
      return;
    }
    const stageIds = stages.map((s) => s.stageId);
    if (new Set(stageIds).size !== stageIds.length) {
      message.warning('阶段不能重复');
      return;
    }
    setCreating(true);
    try {
      await createTemplate({
        code: values.code.trim(),
        name: values.name.trim(),
        ...(values.version?.trim() ? { version: values.version.trim() } : {}),
        stages,
      });
      message.success('模板已创建');
      setCreateOpen(false);
      form.resetFields();
      await loadTemplates();
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const columns: ColumnsType<RequirementTemplate> = [
    { title: '编码', dataIndex: 'code', width: 160 },
    { title: '名称', dataIndex: 'name', ellipsis: true },
    { title: '版本', dataIndex: 'version', width: 110 },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 80,
      render: (v: boolean) => (v ? <Tag color="success">启用</Tag> : <Tag>停用</Tag>),
    },
    {
      title: '阶段（审批开关）',
      key: 'stages',
      render: (_, tpl) => (
        <Space size={[4, 4]} wrap>
          {tpl.stages.map((s) => (
            <Tag
              key={s.stageId}
              color={s.approvalRequired ? 'orange' : 'default'}
              title={
                s.reviewRequired
                  ? `${stageLabel(s.stageId)}：需审批 + 需评审`
                  : `${stageLabel(s.stageId)}：${s.approvalRequired ? '需审批' : '免审批'}`
              }
            >
              {stageLabel(s.stageId)}
              {s.approvalRequired ? '（审批）' : ''}
              {s.reviewRequired ? '（评审）' : ''}
            </Tag>
          ))}
        </Space>
      ),
    },
    {
      title: '更新时间',
      dataIndex: 'updatedAt',
      width: 180,
      render: (v?: string) => (v ? <Typography.Text type="secondary">{v}</Typography.Text> : '-'),
    },
  ];

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="流程模板（org RequirementTemplate）"
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} onClick={() => void loadTemplates()}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新建模板
            </Button>
          </Space>
        }
      >
        <Table<RequirementTemplate>
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={templates}
          pagination={false}
          locale={{ emptyText: '暂无模板，点击右上角「新建模板」创建' }}
        />
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 16 }}>
          说明：本页管理 org 的 RequirementTemplate（阶段列表 + 审批/评审开关），是「新建需求」下拉的数据源；
          flow 的 FlowTemplate 发布流转（draft → in-review → active → superseded）后端 API 就绪后在此接入。
        </Typography.Text>
      </Card>

      <Modal
        title="新建流程模板"
        open={createOpen}
        onOk={() => void handleCreate()}
        confirmLoading={creating}
        onCancel={() => setCreateOpen(false)}
        okText="创建"
        width={640}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="code" label="模板编码" rules={[{ required: true, message: '编码必填' }]}>
            <Input placeholder="如 default-flow / flight / arch-heavy" />
          </Form.Item>
          <Form.Item name="name" label="模板名称" rules={[{ required: true, message: '名称必填' }]}>
            <Input placeholder="如 默认五阶段流程 / 机票发布流程" />
          </Form.Item>
          <Form.Item name="version" label="版本" extra="留空默认 v1.0.0">
            <Input placeholder="v1.0.0" />
          </Form.Item>
          <Form.Item
            label="阶段列表（审批/评审开关）"
            required
            style={{ marginBottom: 0 }}
          >
            <Form.List name="stages" initialValue={[{}]}>
              {(fields, { add, remove }) => (
                <Space direction="vertical" size="small" style={{ display: 'flex' }}>
                  {fields.map(({ key, name, ...restField }) => (
                    <Space key={key} align="baseline" wrap>
                      <Form.Item
                        {...restField}
                        name={[name, 'stageId']}
                        rules={[{ required: true, message: '选阶段' }]}
                        style={{ marginBottom: 8 }}
                      >
                        <Select
                          style={{ width: 180 }}
                          placeholder="选择阶段"
                          options={STAGE_IDS.map((id) => ({ label: stageLabel(id), value: id }))}
                        />
                      </Form.Item>
                      <Form.Item
                        {...restField}
                        name={[name, 'approvalRequired']}
                        valuePropName="checked"
                        style={{ marginBottom: 8 }}
                      >
                        <Switch checkedChildren="审批" unCheckedChildren="免审批" />
                      </Form.Item>
                      <Form.Item
                        {...restField}
                        name={[name, 'reviewRequired']}
                        valuePropName="checked"
                        style={{ marginBottom: 8 }}
                      >
                        <Switch checkedChildren="评审" unCheckedChildren="免评审" />
                      </Form.Item>
                      <Button size="small" danger onClick={() => remove(name)}>
                        删除
                      </Button>
                    </Space>
                  ))}
                  <Button type="dashed" block onClick={() => add({})} icon={<PlusOutlined />}>
                    添加阶段
                  </Button>
                </Space>
              )}
            </Form.List>
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
