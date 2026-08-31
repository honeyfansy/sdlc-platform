import { useCallback, useEffect, useMemo, useState } from 'react';
import { App, Button, Card, Form, Input, Modal, Radio, Select, Space, Table, Tag, Typography, Upload } from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import type { UploadFile } from 'antd/es/upload/interface';
import type { ColumnsType } from 'antd/es/table';
import {
  getLatestStageDocument,
  listStageDocuments,
  uploadStageDocument,
  type StageDocument,
} from '@/services/stage-document';
import { getRequirements, type Requirement } from '@/services/org';
import { loadCurrentUser } from '@/utils/auth';
import { STAGE_IDS, stageLabel } from '@/utils/stages';

const CONTENT_TYPE_META: Record<StageDocument['contentType'], { label: string; color: string }> = {
  paste: { label: '粘贴', color: 'blue' },
  file: { label: '上传文件', color: 'purple' },
};

/** 上传/粘贴阶段文档（缺口②）：选需求 + 阶段 → 粘贴文本或上传文件（二选一）→ 展示当前文档 + 历史。 */
export default function StageDocuments() {
  const { message } = App.useApp();
  const currentUser = useMemo(() => loadCurrentUser(), []);

  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [requirementId, setRequirementId] = useState<string>();
  const [stageId, setStageId] = useState<string>();

  const [latest, setLatest] = useState<StageDocument>();
  const [history, setHistory] = useState<StageDocument[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);

  const [form] = Form.useForm();
  const [contentType, setContentType] = useState<StageDocument['contentType']>('paste');
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [fileContent, setFileContent] = useState('');
  const [saving, setSaving] = useState(false);

  // 历史条目内容预览
  const [preview, setPreview] = useState<StageDocument>();

  useEffect(() => {
    getRequirements()
      .then((list) => {
        setRequirements(list);
        if (list.length && !requirementId) setRequirementId(list[0].id);
      })
      .catch(() => message.error('加载需求列表失败'));
  }, []);

  // 选中需求变化时，阶段缺省跟随其 currentStage
  useEffect(() => {
    const req = requirements.find((r) => r.id === requirementId);
    if (req?.currentStage) setStageId(req.currentStage);
  }, [requirementId, requirements]);

  const loadDocs = useCallback(
    async (reqId: string, stage: string) => {
      setLoadingDocs(true);
      try {
        setHistory(await listStageDocuments(reqId, stage));
      } catch (err) {
        setHistory([]);
        message.error(err instanceof Error ? err.message : String(err));
      }
      try {
        // 404 = 该阶段暂无文档
        setLatest(await getLatestStageDocument(reqId, stage));
      } catch {
        setLatest(undefined);
      } finally {
        setLoadingDocs(false);
      }
    },
    [message],
  );

  useEffect(() => {
    if (requirementId && stageId) {
      void loadDocs(requirementId, stageId);
    } else {
      setLatest(undefined);
      setHistory([]);
    }
  }, [requirementId, stageId, loadDocs]);

  const handleUpload = async () => {
    if (!requirementId || !stageId) {
      message.warning('请先选择需求与阶段');
      return;
    }
    if (!currentUser) {
      message.warning('请先登录');
      return;
    }
    let values: Record<string, unknown>;
    try {
      values = (await form.validateFields()) as Record<string, unknown>;
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    const content = contentType === 'paste' ? String(values.content ?? '') : fileContent;
    if (content.trim() === '') {
      message.warning(contentType === 'paste' ? '请粘贴文档内容' : '请先选择文件');
      return;
    }
    setSaving(true);
    try {
      const doc = await uploadStageDocument(requirementId, stageId, {
        title: String(values.title),
        content,
        contentType,
        uploadedBy: currentUser.id,
      });
      message.success(`已保存 ${doc.title}（${doc.version ?? 'v?'}）`);
      form.resetFields();
      setFileList([]);
      setFileContent('');
      await loadDocs(requirementId, stageId);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const historyColumns: ColumnsType<StageDocument> = [
    { title: '版本', dataIndex: 'version', width: 70, render: (v?: string) => v ?? '-' },
    { title: '标题', dataIndex: 'title', ellipsis: true },
    {
      title: '来源',
      dataIndex: 'contentType',
      width: 100,
      render: (t: StageDocument['contentType']) => {
        const meta = CONTENT_TYPE_META[t] ?? { label: t, color: 'default' };
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    { title: '上传人', dataIndex: 'uploadedBy', width: 120 },
    { title: '上传时间', dataIndex: 'uploadedAt', width: 190 },
    {
      title: '操作',
      key: 'action',
      width: 90,
      render: (_, doc) => (
        <Button size="small" onClick={() => setPreview(doc)}>
          查看
        </Button>
      ),
    },
  ];

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card title="阶段文档（上传/粘贴，文档驱动 SDLC）">
        <Space size="large" wrap style={{ marginBottom: 16 }}>
          <Select
            style={{ width: 260 }}
            placeholder="选择需求"
            options={requirements.map((r) => ({ label: r.title, value: r.id }))}
            value={requirementId}
            onChange={(v) => setRequirementId(v)}
          />
          <Select
            style={{ width: 180 }}
            placeholder="选择阶段"
            options={STAGE_IDS.map((id) => ({ label: stageLabel(id), value: id }))}
            value={stageId}
            onChange={(v) => setStageId(v)}
          />
        </Space>

        <Form form={form} layout="vertical">
          <Form.Item name="title" label="文档标题" rules={[{ required: true, message: '标题必填' }]}>
            <Input placeholder="如 需求说明书 / 架构方案" style={{ maxWidth: 520 }} />
          </Form.Item>
          <Form.Item label="内容来源（二选一）" style={{ marginBottom: 8 }}>
            <Radio.Group
              value={contentType}
              onChange={(e) => setContentType(e.target.value as StageDocument['contentType'])}
              options={[
                { value: 'paste', label: '粘贴文本' },
                { value: 'file', label: '上传文件' },
              ]}
            />
          </Form.Item>
          {contentType === 'paste' ? (
            <Form.Item name="content" label="粘贴文档内容">
              <Input.TextArea rows={8} placeholder="把文档内容粘贴到这里（markdown / 纯文本均可）" />
            </Form.Item>
          ) : (
            <Form.Item label="选择文件">
              <Upload
                maxCount={1}
                accept=".md,.txt,.markdown,.pdf,.doc,.docx,.xls,.xlsx"
                fileList={fileList}
                beforeUpload={(file) => {
                  // 本地读取文本内容（MVP：按 UTF-8 文本读，二进制格式留集成阶段）
                  const reader = new FileReader();
                  reader.onload = () => {
                    setFileContent(String(reader.result ?? ''));
                    form.setFieldValue('title', file.name);
                  };
                  reader.readAsText(file);
                  return false; // 阻止自动上传
                }}
                onChange={({ fileList: fl }) => {
                  setFileList(fl);
                  if (fl.length === 0) setFileContent('');
                }}
              >
                <Button icon={<UploadOutlined />}>选择文件</Button>
              </Upload>
              <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4 }}>
                内容按文本读取存入 stage_document.content（二进制解析留集成阶段）
              </Typography.Text>
            </Form.Item>
          )}
          <Button type="primary" onClick={() => void handleUpload()} loading={saving}>
            保存到阶段
          </Button>
        </Form>
      </Card>

      <Card
        title={`当前阶段文档（${requirementId && stageId ? `${requirementId} / ${stageLabel(stageId)}` : '未选择'}）`}
        extra={<Button onClick={() => requirementId && stageId && void loadDocs(requirementId, stageId)}>刷新</Button>}
      >
        {latest ? (
          <Space direction="vertical" size={4} style={{ display: 'flex' }}>
            <Space wrap size={[8, 4]}>
              <Typography.Text strong>{latest.title}</Typography.Text>
              <Tag>{latest.version ?? 'v?'}</Tag>
              <Tag color={CONTENT_TYPE_META[latest.contentType]?.color}>
                {CONTENT_TYPE_META[latest.contentType]?.label}
              </Tag>
            </Space>
            <Typography.Text type="secondary">
              上传人：{latest.uploadedBy} ｜ 时间：{latest.uploadedAt}
            </Typography.Text>
            <Typography.Paragraph style={{ marginTop: 8 }}>
              <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>
                {latest.content}
              </pre>
            </Typography.Paragraph>
          </Space>
        ) : (
          <Typography.Text type="secondary">该阶段暂无文档，请在上方上传或粘贴。</Typography.Text>
        )}
      </Card>

      <Card
        title="历史版本"
        extra={<Button onClick={() => requirementId && stageId && void loadDocs(requirementId, stageId)}>刷新</Button>}
      >
        <Table<StageDocument>
          rowKey="id"
          loading={loadingDocs}
          columns={historyColumns}
          dataSource={history}
          pagination={{ pageSize: 10, showSizeChanger: false }}
          locale={{ emptyText: '暂无历史记录' }}
        />
      </Card>

      <Modal
        title={preview ? `${preview.title}（${preview.version ?? 'v?'}）` : '文档内容'}
        open={!!preview}
        onCancel={() => setPreview(undefined)}
        footer={null}
        width={720}
      >
        {preview && (
          <Space direction="vertical" size={4} style={{ display: 'flex' }}>
            <Typography.Text type="secondary">
              来源：{CONTENT_TYPE_META[preview.contentType]?.label} ｜ 上传人：{preview.uploadedBy} ｜{' '}
              {preview.uploadedAt}
            </Typography.Text>
            <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>
              {preview.content}
            </pre>
          </Space>
        )}
      </Modal>
    </Space>
  );
}
