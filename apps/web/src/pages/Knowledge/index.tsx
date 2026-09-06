import { fmtLocalTimeShort } from '@/utils/time';
import { useCallback, useEffect, useRef, useState } from 'react';
import { App, Alert, Button, Card, Form, Input, InputNumber, Modal, Select, Space, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  approveKnowledgeImport,
  createKnowledge,
  getImportQueue,
  listKnowledgePage,
  sampleAuditKnowledge,
  searchKnowledge,
  submitKnowledgeImport,
  writeBackKnowledge,
  type KnowledgeEntry,
  type KnowledgeImportItem,
  type KnowledgeWriteBack,
} from '@/services/knowledge';

/**
 * G-01 知识库 + G-21 知识导入（WBS 3.3 / 5.1.1）。
 *
 * 两层读写规则：知识条目（整合内容）= 唯一检索入口；导入队列（原始记录）只读，
 * 经「清洗 + 人工 Gate 批准」后入库。MVP 只做列表 + 搜索 + 新增表单 + 导入队列展示，
 * 以及「AI 写回」（三语义）/「10% 抽检」两块简单交互；复杂编辑/版本历史留集成阶段。
 */
export default function Knowledge() {
  const { message } = App.useApp();

  // 知识条目（整合内容 = 唯一检索入口）
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<KnowledgeEntry[]>([]);
  const [entryTotal, setEntryTotal] = useState(0);
  const [entryPage, setEntryPage] = useState(1);
  const [entryPageSize, setEntryPageSize] = useState(10);
  const [query, setQuery] = useState('');

  // space 过滤（可选）：输入即时可改，但只在「回车 / 刷新」动作时生效 —— loader 是
  // useCallback 记忆的（deps 不含 space），逐键触发会重建并连带 useEffect 重载整页，
  // 因此用 ref 同步最新值，loader 内部读取（向后兼容：留空则所有调用都不带 space）。
  const [spaceFilter, setSpaceFilter] = useState('');
  const spaceFilterRef = useRef('');

  // 导入队列（原始记录，只读）
  const [queue, setQueue] = useState<KnowledgeImportItem[]>([]);
  const [queueLoading, setQueueLoading] = useState(false);
  const [selectedQueueIds, setSelectedQueueIds] = useState<string[]>([]);

  // 10% 抽检
  const [audit, setAudit] = useState<KnowledgeImportItem[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  // 弹窗
  const [createOpen, setCreateOpen] = useState(false);
  const [writebackOpen, setWritebackOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [createForm] = Form.useForm();
  const [writebackForm] = Form.useForm();
  const [importForm] = Form.useForm();

  const loadEntries = useCallback(async (page = 1, pageSize = 10) => {
    setLoading(true);
    try {
      const q = query.trim();
      const space = spaceFilterRef.current.trim();
      if (q === '') {
        const res = await listKnowledgePage(page, pageSize, space !== '' ? { space } : undefined);
        setEntries(res.items);
        setEntryTotal(res.total);
        setEntryPage(res.page);
        setEntryPageSize(res.pageSize);
      } else {
        const list = await searchKnowledge(q, space !== '' ? space : undefined);
        setEntries(list);
        setEntryTotal(list.length);
        setEntryPage(1);
        setEntryPageSize(10);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [query, message]);

  const loadQueue = useCallback(async () => {
    setQueueLoading(true);
    try {
      const space = spaceFilterRef.current.trim();
      setQueue(await getImportQueue(space !== '' ? space : undefined));
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueLoading(false);
    }
  }, [message]);

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    try {
      const space = spaceFilterRef.current.trim();
      setAudit(await sampleAuditKnowledge(space !== '' ? space : undefined));
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAuditLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  const num = (v: unknown, d: number): number => (typeof v === 'number' ? v : d);
  const tagsOf = (v: unknown): string[] | undefined => {
    if (typeof v !== 'string' || v.trim() === '') return undefined;
    return v
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  };

  const entryColumns: ColumnsType<KnowledgeEntry> = [
    { title: 'id', dataIndex: 'id', key: 'id', ellipsis: true, width: 200 },
    { title: '标题', dataIndex: 'title', key: 'title', ellipsis: true },
    { title: '类型', dataIndex: 'type', key: 'type', width: 100 },
    { title: '空间', dataIndex: 'space', key: 'space', width: 110 },
    {
      title: '标签',
      dataIndex: 'tags',
      key: 'tags',
      width: 180,
      render: (tags?: string[]) =>
        Array.isArray(tags) && tags.length > 0 ? tags.map((t) => <Tag key={t}>{t}</Tag>) : '-',
    },
    {
      title: '置信度',
      dataIndex: 'confidence',
      key: 'confidence',
      width: 90,
      render: (c?: number) => (typeof c === 'number' ? (c * 100).toFixed(0) + '%' : '-'),
    },
    { title: '更新时间', dataIndex: 'updatedAt', key: 'updatedAt', width: 190, render: (v?: string) => (v ? fmtLocalTimeShort(v) : '-') },
  ];

  const queueColumns: ColumnsType<KnowledgeImportItem> = [
    { title: 'id', dataIndex: 'id', key: 'id', ellipsis: true, width: 180 },
    { title: '标题', dataIndex: 'title', key: 'title', ellipsis: true },
    { title: '空间', dataIndex: 'space', key: 'space', width: 110 },
    { title: '来源', dataIndex: 'source', key: 'source', ellipsis: true, width: 160 },
    {
      title: '置信度',
      dataIndex: 'confidence',
      key: 'confidence',
      width: 90,
      render: (c?: number) => (typeof c === 'number' ? (c * 100).toFixed(0) + '%' : '-'),
    },
    { title: '入队时间', dataIndex: 'importedAt', key: 'importedAt', width: 190 },
  ];

  const auditColumns: ColumnsType<KnowledgeImportItem> = [
    { title: 'id', dataIndex: 'id', key: 'id', ellipsis: true, width: 180 },
    { title: '标题', dataIndex: 'title', key: 'title', ellipsis: true },
    { title: '空间', dataIndex: 'space', key: 'space', width: 110 },
    { title: '来源', dataIndex: 'source', key: 'source', ellipsis: true, width: 160 },
    {
      title: '置信度',
      dataIndex: 'confidence',
      key: 'confidence',
      width: 90,
      render: (c?: number) => (typeof c === 'number' ? (c * 100).toFixed(0) + '%' : '-'),
    },
  ];

  const closeCreate = () => {
    setCreateOpen(false);
    createForm.resetFields();
  };

  const closeWriteback = () => {
    setWritebackOpen(false);
    writebackForm.resetFields();
  };

  const closeImport = () => {
    setImportOpen(false);
    importForm.resetFields();
  };

  const handleCreate = async () => {
    let values: Record<string, unknown>;
    try {
      values = (await createForm.validateFields()) as Record<string, unknown>;
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    setSubmitting(true);
    try {
      const entry: KnowledgeEntry = {
        id: String(values.id),
        title: String(values.title),
        content: String(values.content),
        type: String(values.type),
        space: String(values.space),
        tags: tagsOf(values.tags) ?? [],
        sourceRef: String(values.sourceRef),
        confidence: num(values.confidence, 0.5),
        createdAt: '',
        updatedAt: '',
      };
      await createKnowledge(entry);
      message.success('知识条目已保存');
      closeCreate();
      await loadEntries();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleWriteback = async () => {
    let values: Record<string, unknown>;
    try {
      values = (await writebackForm.validateFields()) as Record<string, unknown>;
    } catch {
      return;
    }
    const action = values.action === 'update' || values.action === 'merge' ? values.action : 'add';
    if (action === 'update' && (typeof values.entryId !== 'string' || values.entryId.trim() === '')) {
      message.error('update 需要 entryId');
      return;
    }
    setSubmitting(true);
    try {
      const input: KnowledgeWriteBack = {
        ...(typeof values.entryId === 'string' && values.entryId.trim() !== ''
          ? { entryId: values.entryId.trim() }
          : {}),
        action,
        title: String(values.title),
        content: String(values.content),
        space: String(values.space),
        sourceRef: String(values.sourceRef),
        confidence: num(values.confidence, 0.5),
      };
      await writeBackKnowledge(input);
      message.success(`AI 写回（${action}）完成`);
      closeWriteback();
      await loadEntries();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitImport = async () => {
    let values: Record<string, unknown>;
    try {
      values = (await importForm.validateFields()) as Record<string, unknown>;
    } catch {
      return;
    }
    setSubmitting(true);
    try {
      const item: KnowledgeImportItem = {
        id: String(values.id),
        title: String(values.title),
        content: String(values.content),
        space: String(values.space),
        source: String(values.source),
        confidence: num(values.confidence, 0.5),
      };
      const ids = await submitKnowledgeImport([item]);
      message.success(`已入队 ${ids.length} 项：${ids.join(', ')}`);
      closeImport();
      await loadQueue();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async () => {
    if (selectedQueueIds.length === 0) {
      message.warning('请先勾选要批准的导入项');
      return;
    }
    setSubmitting(true);
    try {
      const space = spaceFilterRef.current.trim();
      const approved = await approveKnowledgeImport(
        selectedQueueIds,
        space !== '' ? space : undefined,
      );
      message.success(`已批准入库 ${approved.length} 条（清洗去项目特定信息）`);
      setSelectedQueueIds([]);
      await loadQueue();
      await loadEntries();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="知识库（整合内容 = 唯一检索入口）"
        extra={
          <Space>
            <Input
              allowClear
              addonBefore="space"
              placeholder="如 flight / hotel，留空=全部"
              style={{ width: 230 }}
              value={spaceFilter}
              onChange={(e) => {
                spaceFilterRef.current = e.target.value;
                setSpaceFilter(e.target.value);
              }}
              onPressEnter={() => {
                // space 是页面级过滤：回车后整页按新 space 重载（留空 = 不带 space，行为同现状）
                void loadEntries();
                void loadQueue();
                void loadAudit();
              }}
            />
            <Input.Search
              allowClear
              placeholder="关键词检索 title/content/tags"
              style={{ width: 240 }}
              onSearch={(v) => {
                setQuery(v);
              }}
            />
            <Button onClick={() => void loadEntries()} loading={loading}>
              刷新
            </Button>
            <Button onClick={() => setWritebackOpen(true)}>AI 写回</Button>
            <Button type="primary" onClick={() => setCreateOpen(true)}>
              新增条目
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="两层读写规则 + AI 写回三语义"
          description={
            <>
              知识条目（整合内容）可更新、是唯一检索入口；导入队列（原始记录）只读，经「清洗 +
              人工 Gate 批准」后入库。AI 写回支持 add 新增 / update 覆盖 / merge 合并三语义，
              永不物理删除（更新走版本覆盖 + updatedAt）。MVP 为关键词检索，embedding / 语义检索
              留集成阶段。
            </>
          }
        />
        <Table<KnowledgeEntry>
          rowKey="id"
          loading={loading}
          columns={entryColumns}
          dataSource={entries}
          pagination={{
            current: entryPage,
            pageSize: entryPageSize,
            total: entryTotal,
            showSizeChanger: true,
            showTotal: (t) => `共 ${t} 条`,
            onChange: (page, pageSize) => void loadEntries(page, pageSize),
          }}
          locale={{ emptyText: '暂无知识条目，点击「新增条目」或「AI 写回」创建' }}
        />
      </Card>

      <Card
        title="导入队列（G-21 原始记录，只读 → 批准入库）"
        extra={
          <Space>
            <Button onClick={() => void loadQueue()} loading={queueLoading}>
              刷新
            </Button>
            <Button onClick={() => setImportOpen(true)}>提交导入</Button>
            <Button type="primary" danger onClick={() => void handleApprove()} loading={submitting}>
              批准入库（{selectedQueueIds.length}）
            </Button>
          </Space>
        }
      >
        <Table<KnowledgeImportItem>
          rowKey="id"
          loading={queueLoading}
          columns={queueColumns}
          dataSource={queue}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          rowSelection={{
            selectedRowKeys: selectedQueueIds,
            onChange: (keys) => setSelectedQueueIds(keys.map(String)),
          }}
          locale={{ emptyText: '暂无待审核导入项' }}
        />
      </Card>

      <Card
        title="10% 抽检（配额导入抽检清单）"
        extra={<Button onClick={() => void loadAudit()} loading={auditLoading}>刷新</Button>}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="按 id 哈希确定性取样 10%，用于人工复核导入质量（抽检命中项不自动入库）"
        />
        <Table<KnowledgeImportItem>
          rowKey="id"
          loading={auditLoading}
          columns={auditColumns}
          dataSource={audit}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          locale={{ emptyText: '当前队列无应抽检项' }}
        />
      </Card>

      <Modal
        title="新增知识条目（UPSERT：同 id 覆盖）"
        open={createOpen}
        onOk={() => void handleCreate()}
        confirmLoading={submitting}
        onCancel={closeCreate}
        width={560}
      >
        <Form form={createForm} layout="vertical">
          <Form.Item name="id" label="条目 id" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 kb-flight-rebook" />
          </Form.Item>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 机票改签规则" />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, message: '必填' }]}>
            <Input.TextArea rows={4} placeholder="知识正文" />
          </Form.Item>
          <Form.Item name="type" label="类型" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 guideline / pattern / decision" />
          </Form.Item>
          <Form.Item name="space" label="空间" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 flight / hotel / dlc-common" />
          </Form.Item>
          <Form.Item name="sourceRef" label="来源引用" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="产物 artifactId 或外部 URL" />
          </Form.Item>
          <Form.Item name="tags" label="标签（逗号分隔，可选）">
            <Input placeholder="如 改签, 规则" />
          </Form.Item>
          <Form.Item name="confidence" label="置信度（0~1，可选）">
            <InputNumber min={0} max={1} step={0.1} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="AI 写回（三语义：add 新增 / update 覆盖 / merge 合并）"
        open={writebackOpen}
        onOk={() => void handleWriteback()}
        confirmLoading={submitting}
        onCancel={closeWriteback}
        width={560}
      >
        <Form form={writebackForm} layout="vertical" initialValues={{ action: 'add' }}>
          <Form.Item name="action" label="写回语义" rules={[{ required: true, message: '必填' }]}>
            <Select
              options={[
                { value: 'add', label: 'add 新增' },
                { value: 'update', label: 'update 覆盖（按 entryId）' },
                { value: 'merge', label: 'merge 合并（同 title+space）' },
              ]}
            />
          </Form.Item>
          <Form.Item name="entryId" label="entryId（update 必填；merge 可选）">
            <Input placeholder="update 目标条目 id" />
          </Form.Item>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '必填' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, message: '必填' }]}>
            <Input.TextArea rows={4} />
          </Form.Item>
          <Form.Item name="space" label="空间" rules={[{ required: true, message: '必填' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="sourceRef" label="来源引用" rules={[{ required: true, message: '必填' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="confidence" label="置信度（0~1，可选）">
            <InputNumber min={0} max={1} step={0.1} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="提交导入（G-21 清单项，入队后人工批准入库）"
        open={importOpen}
        onOk={() => void handleSubmitImport()}
        confirmLoading={submitting}
        onCancel={closeImport}
        width={560}
      >
        <Form form={importForm} layout="vertical">
          <Form.Item name="id" label="导入项 id" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 imp-20260830-001" />
          </Form.Item>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '必填' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="content" label="内容" rules={[{ required: true, message: '必填' }]}>
            <Input.TextArea rows={4} />
          </Form.Item>
          <Form.Item name="space" label="空间" rules={[{ required: true, message: '必填' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="source" label="来源" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如 docs/wiki / artifact:doc-1" />
          </Form.Item>
          <Form.Item name="confidence" label="置信度（0~1，可选）">
            <InputNumber min={0} max={1} step={0.1} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
