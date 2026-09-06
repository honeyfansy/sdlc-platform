import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  App,
  Button,
  Card,
  Collapse,
  Descriptions,
  Divider,
  Form,
  Input,
  Modal,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  Upload,
} from 'antd';
import {
  ColumnHeightOutlined,
  DiffOutlined,
  DownloadOutlined,
  PlusOutlined,
  SwapOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { UploadFile } from 'antd/es/upload/interface';
import type { ColumnsType } from 'antd/es/table';
import {
  getLatestStageDocument,
  listStageDocuments,
  uploadStageDocument,
  type StageDocument,
} from '@/services/stage-document';
import {
  getFlowTemplates,
  getRequirements,
  getUsers,
  type FlowStageDocType,
  type Requirement,
  type User,
} from '@/services/org';
import { generateRequestId } from '@/services/decision';
import { getPipeline, transitionStage } from '@/services/pipeline';
import type { StageStatus } from '@/services/typings';
import StageStatusTag from '@/components/StageStatusTag';
import { loadCurrentUser } from '@/utils/auth';
import { userLabel } from '@/utils/users';
import { fmtLocalTime } from '@/utils/time';
import { getErrorMessage, getHttpStatus } from '@/utils/error';
import { STAGE_IDS, stageLabel } from '@/utils/stages';

const CONTENT_TYPE_META: Record<StageDocument['contentType'], { label: string; color: string }> = {
  paste: { label: '粘贴', color: 'blue' },
  file: { label: '上传文件', color: 'purple' },
};

/** 文档类型显示：无配置（模板未定义）时提供默认 'default' 通用类型。 */
const DEFAULT_DOC_TYPE: FlowStageDocType = { key: 'default', name: '通用（未配置类型）' };

/**
 * 行级文本 diff（同篇两版本 content 比对）：基于 LCS 的行级增删标记。
 * 返回逐行结果：same 保留 / del 旧版独有 / add 新版独有。
 */
interface LineDiffRow {
  type: 'same' | 'del' | 'add';
  text: string;
}

export function lineDiff(oldText: string, newText: string): LineDiffRow[] {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  const n = a.length;
  const m = b.length;
  // LCS DP（文档行数通常不大；超长回退为全差异）
  if (n * m > 4_000_000) {
    return [...a.map((text): LineDiffRow => ({ type: 'del', text })), ...b.map((text): LineDiffRow => ({ type: 'add', text }))];
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      rows.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    rows.push({ type: 'del', text: a[i] });
    i += 1;
  }
  while (j < m) {
    rows.push({ type: 'add', text: b[j] });
    j += 1;
  }
  return rows;
}

/** 下载文本为文件（docName 或 版本号.md）。 */
function downloadDoc(doc: StageDocument): void {
  const ext = doc.contentType === 'file' && doc.docName?.includes('.') ? '' : '.md';
  const fileName = `${doc.docName || doc.title || doc.version || 'doc'}${ext}`;
  const blob = new Blob([doc.content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

/** 需求某阶段的分组视图：docType → docKey 篇 → 版本列表（新→旧）。 */
interface DocGroup {
  docType: string;
  docTypeName: string;
  docs: DocView[];
}

interface DocView {
  doc: StageDocument; // 最新版
  versions: StageDocument[]; // 该 docKey 全部版本（服务端新→旧）
}

function groupDocs(docs: StageDocument[], docTypes: FlowStageDocType[]): DocGroup[] {
  const typeNameOf = (key: string): string =>
    docTypes.find((d) => d.key === key)?.name ?? (key === 'default' ? '通用' : key);
  const keys = [...new Set(docs.map((d) => d.docType ?? 'default'))];
  return keys
    .map((docType) => {
      const same = docs.filter((d) => (d.docType ?? 'default') === docType);
      const docKeys = [...new Set(same.map((d) => d.docKey ?? d.id))];
      const docsOfType: DocView[] = docKeys.map((docKey) => {
        const versions = same.filter((d) => (d.docKey ?? d.id) === docKey);
        return { doc: versions[0]!, versions };
      });
      return { docType, docTypeName: typeNameOf(docType), docs: docsOfType };
    })
    .sort((a, b) => a.docType.localeCompare(b.docType));
}

/**
 * 上传/粘贴阶段文档（缺口②）+ 手动流转（B1，门控调度阶段 2）。
 *
 * 批次3 #4 重构：
 *  - 每个阶段需上传的文档类型（docType）来自 flow 模板阶段节点配置（可空 → 通用 default）；
 *  - 同 docType 下可多篇（docKey），篇内版本链（同 docKey 多次上传 = 新版本）；
 *  - 「新增文档」区可折叠（Collapse），历史版本区默认展示（含查看 / 下载 / 同篇两版 diff）；
 *  - 上传文件 docName=原文件名；粘贴需自定义标题。
 */
interface StageDocumentsProps {
  /** 嵌入模式：指定需求 id 后隐藏「选择需求」下拉，锁定该需求（自身不再拉全量需求列表） */
  requirementId?: string;
}

export default function StageDocuments({ requirementId: lockedRequirementId }: StageDocumentsProps) {
  const { message } = App.useApp();
  const currentUser = useMemo(() => loadCurrentUser(), []);

  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [requirementId, setRequirementId] = useState<string | undefined>(lockedRequirementId);
  const [stageId, setStageId] = useState<string>();
  const [docType, setDocType] = useState<string>('default');
  const [docTypes, setDocTypes] = useState<FlowStageDocType[]>([]);

  const [docs, setDocs] = useState<StageDocument[]>([]);
  const [latest, setLatest] = useState<StageDocument>();
  const [loadingDocs, setLoadingDocs] = useState(false);

  const [form] = Form.useForm();
  const [contentType, setContentType] = useState<StageDocument['contentType']>('paste');
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [fileContent, setFileContent] = useState('');
  const [saving, setSaving] = useState(false);
  /** 编辑模式：null=新建篇；非 null=向该篇追加新版本（docKey 锁定）。 */
  const [editingDoc, setEditingDoc] = useState<StageDocument | null>(null);
  /** 上传/粘贴面板展开（默认收起 —— 修改操作相对少，避免遮挡历史）。 */
  const [editorActive, setEditorActive] = useState(false);

  // 手动流转（B1）
  const [transitioning, setTransitioning] = useState(false);
  const [lastTransition, setLastTransition] = useState<{ stageId: string; status: StageStatus }>();

  // 历史条目内容预览
  const [preview, setPreview] = useState<StageDocument>();
  // diff 弹窗（同篇两版）
  const [diffTarget, setDiffTarget] = useState<{ a: StageDocument; b: StageDocument }>();

  const loadRequirements = useCallback(async (): Promise<Requirement[]> => {
    try {
      const list = await getRequirements();
      setRequirements(list);
      if (list.length && !requirementId) setRequirementId(list[0].id);
      return list;
    } catch {
      message.error('加载需求列表失败');
      return [];
    }
  }, [message, requirementId]);

  useEffect(() => {
    void loadRequirements();
  }, [loadRequirements]);

  // 嵌入模式：外部锁定需求变化时同步；独立页模式不干预用户选择
  useEffect(() => {
    if (lockedRequirementId !== undefined) setRequirementId(lockedRequirementId);
  }, [lockedRequirementId]);

  // 用户 id → 用户名（上传人显示；加载失败回退显示裸 id）
  useEffect(() => {
    getUsers()
      .then(setUsers)
      .catch(() => setUsers([]));
  }, []);

  const userNameOf = useCallback(
    (id: string) => {
      const u = users.find((x) => x.id === id);
      return u ? userLabel(u, users) : id;
    },
    [users],
  );

  // 选中需求变化时，阶段缺省跟随其 currentStage
  useEffect(() => {
    const req = requirements.find((r) => r.id === requirementId);
    if (req?.currentStage) setStageId(req.currentStage);
  }, [requirementId, requirements]);

  // 需求变化 → 按需求模板（templateRef）拉该阶段 docTypes；stageId 变化时同步
  useEffect(() => {
    let cancelled = false;
    const req = requirements.find((r) => r.id === requirementId);
    if (!req || !stageId) {
      if (!cancelled) setDocTypes([]);
      return;
    }
    getFlowTemplates(req.templateRefId)
      .then((templates) => {
        if (cancelled) return;
        const tpl = templates.find((t) => t.version === req.templateRefVersion) ?? templates[0];
        const node = tpl?.nodes.find((n) => n.stageId === stageId);
        const types = node?.docTypes ?? [];
        setDocTypes(types);
        // docType 缺省跟随模板第一个类型
        setDocType((prev) => (types.some((t) => t.key === prev) ? prev : (types[0]?.key ?? 'default')));
      })
      .catch(() => {
        if (!cancelled) setDocTypes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [requirementId, stageId, requirements]);

  const loadDocs = useCallback(
    async (reqId: string, stage: string) => {
      setLoadingDocs(true);
      try {
        const list = await listStageDocuments(reqId, stage);
        setDocs(list);
      } catch (err) {
        setDocs([]);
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
      setDocs([]);
    }
  }, [requirementId, stageId, loadDocs]);

  const handleOpenNew = () => {
    setEditingDoc(null);
    form.resetFields();
    setFileList([]);
    setFileContent('');
    setContentType('paste');
    setEditorActive(true);
  };

  /** 向某篇追加新版本：表单预填（docKey 锁定 + 标题沿用 docName） */
  const handleOpenAppend = (doc: StageDocument) => {
    setEditingDoc(doc);
    setContentType(doc.contentType);
    form.setFieldsValue({ docName: doc.docName ?? doc.title });
    setFileList([]);
    setFileContent('');
    setEditorActive(true);
  };

  const handleSave = async () => {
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
    // docName：更新既有篇 → 沿用原篇名（docName 是篇标识，不随内容版本变）；
    // 新建粘贴 → 用户自定义标题（必填）；新建上传 → 原文件名
    const isPaste = contentType === 'paste';
    const inputName = String(values.docName ?? '').trim();
    const docName = editingDoc
      ? inputName || editingDoc.docName || editingDoc.title || ''
      : isPaste
        ? inputName
        : (fileList[0]?.name ?? '');
    if (!editingDoc && isPaste && docName === '') {
      message.warning('粘贴文档需要填写文档名（自定义标题，用于区分同类型多篇）');
      return;
    }
    if (!editingDoc && fileList.length === 0 && contentType === 'file') {
      message.warning('请先选择要上传的文件');
      return;
    }
    const docKey = editingDoc?.docKey ?? editingDoc?.id; // 追加版本 → 锁定该篇
    setSaving(true);
    try {
      const doc = await uploadStageDocument(requirementId, stageId, {
        title: docName || (fileList[0]?.name ?? ''),
        content,
        contentType,
        uploadedBy: currentUser.id,
        docType,
        ...(docKey !== undefined ? { docKey } : {}),
        docName: docName || fileList[0]?.name,
      });
      message.success(
        editingDoc
          ? `已更新「${doc.docName ?? doc.title}」→ ${doc.version ?? 'v?'}`
          : `已保存 ${doc.docName ?? doc.title}（${doc.version ?? 'v?'}）`,
      );
      form.resetFields();
      setFileList([]);
      setFileContent('');
      setEditingDoc(null);
      setEditorActive(false);
      await loadDocs(requirementId, stageId);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  /**
   * 手动流转（B1）：仅 pending + manual 阶段可流转；成功后刷新需求列表 + 当前阶段文档 +
   * 重新拉 pipeline 回显目标阶段状态（刷新 pipeline）。失败 409 = 阶段非 pending（状态冲突）。
   */
  const handleTransition = async () => {
    if (!requirementId || !stageId) {
      message.warning('请先选择需求与阶段');
      return;
    }
    const req = requirements.find((r) => r.id === requirementId);
    if (!req) {
      message.warning('需求不存在，请重新选择');
      return;
    }
    if (!req.projectId) {
      message.warning('该需求缺少 projectId，无法流转');
      return;
    }
    setTransitioning(true);
    try {
      await transitionStage({
        requestId: generateRequestId(),
        projectId: req.projectId,
        stageId,
      });
      message.success(`阶段「${stageLabel(stageId)}」已流转`);
      // 刷新 pipeline：需求列表（currentStage 可能已推进）+ 当前阶段文档 + pipeline 状态回显
      await loadRequirements();
      await loadDocs(requirementId, stageId);
      try {
        const pipeline = await getPipeline(req.projectId);
        const status = pipeline.stages[stageId]?.status;
        if (status) setLastTransition({ stageId, status });
      } catch {
        // pipeline 刷新失败不阻塞（message.success 已提示流转成功）
      }
    } catch (err) {
      if (getHttpStatus(err) === 409) {
        message.error(`流转失败：阶段非 pending（状态冲突）— ${getErrorMessage(err)}`);
      } else {
        message.error(getErrorMessage(err));
      }
    } finally {
      setTransitioning(false);
    }
  };

  const groups = useMemo(() => groupDocs(docs, docTypes), [docs, docTypes]);
  const currentReqTitle = requirementId
    ? requirements.find((r) => r.id === requirementId)?.title ?? requirementId
    : undefined;

  const renderVersionTable = (view: DocView) => {
    const columns: ColumnsType<StageDocument> = [
      { title: '版本', dataIndex: 'version', width: 70, render: (v?: string) => v ?? '-' },
      {
        title: '来源',
        dataIndex: 'contentType',
        width: 90,
        render: (t: StageDocument['contentType']) => {
          const meta = CONTENT_TYPE_META[t] ?? { label: t, color: 'default' };
          return <Tag color={meta.color}>{meta.label}</Tag>;
        },
      },
      { title: '上传人', dataIndex: 'uploadedBy', width: 110, render: (v: string) => userNameOf(v) },
      {
        title: '上传时间',
        dataIndex: 'uploadedAt',
        width: 170,
        render: (v: string) => fmtLocalTime(v),
      },
      {
        title: '操作',
        key: 'action',
        width: 220,
        render: (_, doc) => (
          <Space size={4} wrap>
            <Button size="small" onClick={() => setPreview(doc)}>
              查看
            </Button>
            <Button size="small" icon={<DownloadOutlined />} onClick={() => downloadDoc(doc)}>
              下载
            </Button>
            {view.versions.length >= 2 && view.versions[view.versions.length - 1]?.id !== doc.id && (
              <Button
                size="small"
                icon={<DiffOutlined />}
                onClick={() =>
                  setDiffTarget({
                    a: doc, // 当前（较新）版本
                    b: view.versions.find((v) => v.id !== doc.id)!,
                  })
                }
              >
                与上一版 diff
              </Button>
            )}
          </Space>
        ),
      },
    ];
    return (
      <Table<StageDocument>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={view.versions}
        pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
        locale={{ emptyText: '暂无版本记录' }}
      />
    );
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card title="阶段文档（上传/粘贴，文档驱动 SDLC）">
        <Space size="large" wrap style={{ marginBottom: 16 }}>
          {lockedRequirementId === undefined ? (
            <Select
              style={{ width: 260 }}
              placeholder="选择需求"
              options={requirements.map((r) => ({ label: r.title, value: r.id }))}
              value={requirementId}
              onChange={(v) => {
                setRequirementId(v);
                setLastTransition(undefined);
              }}
            />
          ) : (
            <Typography.Text strong>{currentReqTitle}</Typography.Text>
          )}
          <Select
            style={{ width: 180 }}
            placeholder="选择阶段"
            options={STAGE_IDS.map((id) => ({ label: stageLabel(id), value: id }))}
            value={stageId}
            onChange={(v) => {
              setStageId(v);
              setLastTransition(undefined);
            }}
          />
          <Button
            type="primary"
            icon={<SwapOutlined />}
            loading={transitioning}
            disabled={!requirementId || !stageId}
            onClick={() => void handleTransition()}
          >
            流转
          </Button>
          {lastTransition && (
            <Tag color="success" style={{ marginRight: 0 }}>
              {stageLabel(lastTransition.stageId)} 已流转 →{' '}
              <StageStatusTag status={lastTransition.status} />
            </Tag>
          )}
        </Space>
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 16 }}>
          「流转」仅对 manual 阶段生效（门控调度：上传文档后手动推进 pending → done）；非 pending
          阶段返回 409。文档类型（docType）在「流程模板（FlowTemplate）」的对应阶段上配置，可增删改。
        </Typography.Text>

        {/* 上传/粘贴区：默认收起（修改操作相对少） */}
        <Collapse
          activeKey={editorActive ? ['editor'] : []}
          onChange={(keys) => setEditorActive((keys as string[]).includes('editor'))}
          items={[
            {
              key: 'editor',
              label: (
                <Space>
                  {editingDoc ? (
                    <Typography.Text>
                      追加新版本：{editingDoc.docName ?? editingDoc.title}（{editingDoc.version ?? 'v?'} →
                      新版本）
                    </Typography.Text>
                  ) : (
                    <Typography.Text>新增文档（选类型 → 粘贴或上传）</Typography.Text>
                  )}
                </Space>
              ),
              children: (
                <Form form={form} layout="vertical">
                  <Space wrap size="large" align="start">
                    <Form.Item label="文档类型" required style={{ marginBottom: 8 }}>
                      <Select
                        style={{ width: 220 }}
                        value={docType}
                        onChange={(v) => setDocType(v)}
                        disabled={editingDoc !== null} // 追加版本不改类型
                        options={(docTypes.length > 0 ? docTypes : [DEFAULT_DOC_TYPE]).map((t) => ({
                          value: t.key,
                          label: `${t.name}${t.required ? '（必填）' : ''}`,
                        }))}
                      />
                    </Form.Item>
                    <Form.Item label="内容来源" required style={{ marginBottom: 8 }}>
                      <Radio.Group
                        value={contentType}
                        onChange={(e) => {
                          const next = e.target.value as StageDocument['contentType'];
                          setContentType(next);
                          form.resetFields(['content', 'docName']);
                          setFileList([]);
                          setFileContent('');
                        }}
                        options={[
                          { value: 'paste', label: '粘贴文本' },
                          { value: 'file', label: '上传文件' },
                        ]}
                      />
                    </Form.Item>
                  </Space>

                  {contentType === 'paste' ? (
                    <Space direction="vertical" size={0} style={{ display: 'flex' }}>
                      <Form.Item
                        name="docName"
                        label="文档名（自定义标题，用于区分同类型多篇）"
                        rules={[{ required: true, message: '粘贴文档请填写文档名' }]}
                        style={{ marginBottom: 8 }}
                      >
                        <Input placeholder="如 需求 schema / 内容 Spec（粘贴内容需自定义标题）" style={{ maxWidth: 420 }} />
                      </Form.Item>
                      <Form.Item name="content" label="粘贴文档内容" rules={[{ required: true, message: '粘贴内容必填' }]}>
                        <Input.TextArea rows={8} placeholder="把文档内容粘贴到这里（markdown / 纯文本均可）" />
                      </Form.Item>
                    </Space>
                  ) : (
                    <Form.Item label="选择文件（文档名自动取原文件名）">
                      <Upload
                        maxCount={1}
                        accept=".md,.txt,.markdown"
                        fileList={fileList}
                        beforeUpload={(file) => {
                          // 本地读取文本内容（MVP：按 UTF-8 文本读，二进制格式留集成阶段）
                          const reader = new FileReader();
                          reader.onload = () => setFileContent(String(reader.result ?? ''));
                          reader.readAsText(file);
                          return false; // 阻止自动上传
                        }}
                        onChange={({ fileList: fl }) => {
                          setFileList(fl);
                          if (fl.length === 0) setFileContent('');
                        }}
                      >
                        <Button icon={<UploadOutlined />}>选择文件（.md/.txt）</Button>
                      </Upload>
                      <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4 }}>
                        内容按文本读取存入文档正文（二进制解析留集成阶段）；文件名作为文档名，无需手动填写。
                      </Typography.Text>
                    </Form.Item>
                  )}
                  <Space>
                    <Button type="primary" icon={<PlusOutlined />} onClick={() => void handleSave()} loading={saving}>
                      {editingDoc ? `保存为新版本（${editingDoc.docKey ? '更新该篇' : ''}）` : '保存为新文档'}
                    </Button>
                    {editingDoc && (
                      <Button onClick={() => { setEditingDoc(null); form.resetFields(); }}>取消（回到新建）</Button>
                    )}
                  </Space>
                </Form>
              ),
            },
          ]}
        />
      </Card>

      {/* 文档列表：按 docType 分组 → 篇 → 版本历史（默认展示，查看/下载/diff 都在这里） */}
      <Card
        title={`阶段文档总览（${requirementId && stageId ? `${currentReqTitle} / ${stageLabel(stageId)}` : '未选择'}）`}
        extra={
          <Space>
            <Button size="small" type="primary" ghost onClick={handleOpenNew}>
              新增文档
            </Button>
            <Button onClick={() => requirementId && stageId && void loadDocs(requirementId, stageId)}>
              刷新
            </Button>
          </Space>
        }
      >
        {groups.length === 0 ? (
          <Space direction="vertical" size={8}>
            <Typography.Text type="secondary">
              该阶段暂无文档。点击右上角「新增文档」，选择类型后粘贴或上传。
            </Typography.Text>
            {docTypes.length > 0 && (
              <Typography.Text type="secondary">
                本阶段配置的文档类型：{docTypes.map((t) => `${t.name}${t.required ? '（必填）' : ''}`).join('、')}
              </Typography.Text>
            )}
          </Space>
        ) : (
          <Space direction="vertical" size="large" style={{ display: 'flex' }}>
            {groups.map((group) => (
              <Card
                key={group.docType}
                size="small"
                title={
                  <Space size={8}>
                    <Typography.Text strong>{group.docTypeName}</Typography.Text>
                    <Tag color="blue">{group.docType}</Tag>
                    <Typography.Text type="secondary">{group.docs.length} 篇</Typography.Text>
                  </Space>
                }
                extra={
                  <Button
                    size="small"
                    icon={<PlusOutlined />}
                    onClick={() => {
                      setDocType(group.docType);
                      handleOpenNew();
                    }}
                  >
                    加一篇
                  </Button>
                }
              >
                <Space direction="vertical" size="large" style={{ display: 'flex' }}>
                  {group.docs.map((view) => (
                    <Card
                      key={view.doc.docKey ?? view.doc.id}
                      size="small"
                      title={
                        <Space size={8}>
                          <ColumnHeightOutlined />
                          <Typography.Text strong>{view.doc.docName ?? view.doc.title}</Typography.Text>
                          <Tag>{view.doc.version ?? 'v?'}</Tag>
                          <Typography.Text type="secondary">
                            上传人：{userNameOf(view.doc.uploadedBy)} ｜ {fmtLocalTime(view.doc.uploadedAt)}
                          </Typography.Text>
                        </Space>
                      }
                      extra={
                        <Space>
                          <Button
                            size="small"
                            icon={<PlusOutlined />}
                            onClick={() => handleOpenAppend(view.doc)}
                          >
                            更新此篇
                          </Button>
                          <Button size="small" onClick={() => setPreview(view.doc)}>
                            查看最新
                          </Button>
                          <Button size="small" icon={<DownloadOutlined />} onClick={() => downloadDoc(view.doc)}>
                            下载最新
                          </Button>
                        </Space>
                      }
                    >
                      {renderVersionTable(view)}
                    </Card>
                  ))}
                </Space>
              </Card>
            ))}
          </Space>
        )}
      </Card>

      {/* 查看内容 */}
      <Modal
        title={
          preview
            ? `${preview.docName ?? preview.title}（${preview.version ?? 'v?'}）${
                preview.contentType === 'file' ? ' · 文件' : ' · 粘贴'
              }`
            : '文档内容'
        }
        open={!!preview}
        onCancel={() => setPreview(undefined)}
        footer={
          preview ? (
            <Space>
              <Button icon={<DownloadOutlined />} onClick={() => preview && downloadDoc(preview)}>
                下载
              </Button>
              <Button type="primary" onClick={() => setPreview(undefined)}>
                关闭
              </Button>
            </Space>
          ) : null
        }
        width={760}
      >
        {preview && (
          <Space direction="vertical" size={4} style={{ display: 'flex' }}>
            <Typography.Text type="secondary">
              类型：{preview.docType ?? 'default'} ｜ 来源：{CONTENT_TYPE_META[preview.contentType]?.label} ｜
              上传人：{userNameOf(preview.uploadedBy)} ｜ {fmtLocalTime(preview.uploadedAt)}
            </Typography.Text>
            <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>
              {preview.content}
            </pre>
          </Space>
        )}
      </Modal>

      {/* 同篇两版 diff（#5） */}
      <Modal
        title={
          diffTarget
            ? `diff：${diffTarget.a.docName ?? diffTarget.a.title}（${diffTarget.a.version} vs ${diffTarget.b.version}）`
            : '文档版本 diff'
        }
        open={!!diffTarget}
        onCancel={() => setDiffTarget(undefined)}
        footer={<Button type="primary" onClick={() => setDiffTarget(undefined)}>关闭</Button>}
        width={860}
      >
        {diffTarget && (
          <Space direction="vertical" size={8} style={{ display: 'flex' }}>
            <Descriptions
              size="small"
              column={2}
              items={[
                { key: 'a', label: '旧版本（A）', children: `${diffTarget.a.version} · ${fmtLocalTime(diffTarget.a.uploadedAt)}` },
                { key: 'b', label: '新版本（B）', children: `${diffTarget.b.version} · ${fmtLocalTime(diffTarget.b.uploadedAt)}` },
              ]}
            />
            <Divider style={{ margin: '4px 0' }} />
            <div
              style={{
                maxHeight: 420,
                overflow: 'auto',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 12,
              }}
            >
              {lineDiff(diffTarget.b.content, diffTarget.a.content).map((row, i) => (
                <div
                  key={i}
                  style={{
                    padding: '1px 8px',
                    background:
                      row.type === 'add'
                        ? 'rgba(82,196,26,0.12)'
                        : row.type === 'del'
                          ? 'rgba(255,77,79,0.12)'
                          : undefined,
                    color: row.type === 'add' ? '#237804' : row.type === 'del' ? '#cf1322' : undefined,
                  }}
                >
                  {row.type === 'add' ? '+ ' : row.type === 'del' ? '- ' : '  '}
                  {row.text || ' '}
                </div>
              ))}
            </div>
          </Space>
        )}
      </Modal>
    </Space>
  );
}
