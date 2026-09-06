import { useCallback, useEffect, useState } from 'react';
import { App, Alert, Button, Card, Form, Input, Modal, Select, Space, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { createPrompt, listPrompts, type PromptTemplate } from '@/services/prompt';
import { STAGE_IDS, stageLabel } from '@/utils/stages';
import { fmtLocalTimeShort } from '@/utils/time';

/**
 * G-20 prompt 模板库（WBS 5.4）：模板 id / name / stageId / version / tags 列表 + 简单新增。
 *
 * 与 StageConfig.promptRef 衔接：模板 id 即阶段配置 promptRef 的引用目标
 * （@dlc/contracts F-1000，见 services/prompt.ts）。MVP 只做列表展示 + 新增（UPSERT），
 * 复杂编辑/删除与版本升级影响评估（按 id + stageId 引用清单）留集成阶段。
 */
export default function Prompts() {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setTemplates(await listPrompts());
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns: ColumnsType<PromptTemplate> = [
    { title: '模板 id', dataIndex: 'id', key: 'id', ellipsis: true },
    { title: '名称', dataIndex: 'name', key: 'name' },
    { title: '阶段', dataIndex: 'stageId', key: 'stageId', width: 110, render: (v: string) => stageLabel(v) },
    { title: '版本', dataIndex: 'version', key: 'version', width: 100 },
    {
      title: '标签',
      dataIndex: 'tags',
      key: 'tags',
      width: 220,
      render: (tags?: string[]) =>
        Array.isArray(tags) && tags.length > 0 ? tags.map((t) => <Tag key={t}>{t}</Tag>) : '-',
    },
    { title: '更新时间', dataIndex: 'updatedAt', key: 'updatedAt', width: 200, render: (v?: string) => (v ? fmtLocalTimeShort(v) : '-') },
  ];

  const closeCreate = () => {
    setCreateOpen(false);
    form.resetFields();
  };

  const handleCreate = async () => {
    let values: { tags?: string } & Record<string, unknown>;
    try {
      values = (await form.validateFields()) as { tags?: string } & Record<string, unknown>;
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    setSubmitting(true);
    try {
      const tags =
        typeof values.tags === 'string' && values.tags.trim() !== ''
          ? values.tags
              .split(/[,，\s]+/)
              .map((s: string) => s.trim())
              .filter(Boolean)
          : undefined;
      await createPrompt({ ...values, tags } as PromptTemplate);
      message.success('模板已保存');
      closeCreate();
      await load();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="Prompt 模板库"
        extra={
          <Space>
            <Button onClick={() => void load()} loading={loading}>
              刷新
            </Button>
            <Button type="primary" onClick={() => setCreateOpen(true)}>
              新增模板
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="prompt 模板库：与 StageConfig.promptRef 衔接"
          description={
            <>
              模板 id 即阶段配置 StageConfig.promptRef（F-1000）的引用目标，阶段执行时按
              promptRef 取模板内容注入上下文。版本管理 + 升级影响评估（按 id + stageId
              引用清单评估变更影响）在集成阶段接入；当前为 MVP：列表展示 + 简单新增（UPSERT）。
            </>
          }
        />
        <Table<PromptTemplate>
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={templates}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          locale={{ emptyText: '暂无模板，点击「新增模板」创建' }}
        />
      </Card>

      <Modal
        title="新增 prompt 模板（UPSERT：同 id 覆盖）"
        open={createOpen}
        onOk={() => void handleCreate()}
        confirmLoading={submitting}
        onCancel={closeCreate}
        width={560}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="id"
            label="模板 id（= StageConfig.promptRef 引用值）"
            rules={[{ required: true, message: '必填' }]}
          >
            <Input placeholder="如 req-prompter-v1" />
          </Form.Item>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 需求阶段提示词" />
          </Form.Item>
          <Form.Item name="stageId" label="阶段" rules={[{ required: true, message: '必填' }]}>
            <Select
              placeholder="选择阶段"
              options={STAGE_IDS.map((id) => ({ label: stageLabel(id), value: id }))}
            />
          </Form.Item>
          <Form.Item name="version" label="版本" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 v1.0.0" />
          </Form.Item>
          <Form.Item name="content" label="模板正文" rules={[{ required: true, message: '必填' }]}>
            <Input.TextArea rows={5} placeholder="阶段执行提示词正文" />
          </Form.Item>
          <Form.Item name="tags" label="标签（逗号分隔，可选）">
            <Input placeholder="如 requirements, 起草" />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
