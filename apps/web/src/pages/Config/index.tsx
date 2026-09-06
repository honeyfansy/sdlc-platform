import { useCallback, useEffect, useState } from 'react';
import {
  App,
  Button,
  Card,
  Checkbox,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import {
  createFlowTemplate,
  createTemplate,
  deleteFlowTemplate,
  getFlowTemplates,
  getTemplates,
  publishFlowTemplate,
  updateFlowTemplate,
  updateTemplate,
  type FlowTemplate,
  type FlowTemplateNode,
  type FlowTemplateStatus,
  type FlowStageDocType,
  type RequirementTemplate,
  type RequirementTemplateStage,
} from '@/services/org';
import { fmtLocalTimeShort } from '@/utils/time';
import { getErrorMessage } from '@/utils/error';
import { FLOW_LIBRARY_IDS, FLOW_LIBRARY_LABELS, STAGE_IDS, stageLabel } from '@/utils/stages';
import GateProfileManager from './GateProfileManager';

/**
 * 配置台：org RequirementTemplate + flow FlowTemplate 双区块。
 *
 * - 「org 流程模板」：RequirementTemplate（GET/POST /api/v1/templates，阶段列表 + 审批/评审开关，
 *   不含人），是「新建需求」页选择模板下拉的数据源。
 * - 「流程模板（FlowTemplate）」：真正驱动流程引擎的模板（GET/POST/PUT/DELETE /api/v1/flow-templates
 *   + POST .../publish）。状态只经发布流转：draft → in-review → active（旧 active → superseded），
 *   in-review → active 前置 F-1005 校验（无环/必做齐备/连通）。
 */

// ===========================================================================
// org 流程模板（RequirementTemplate）
// ===========================================================================

interface TemplateFormValues {
  code: string;
  name: string;
  version?: string;
  stages?: { stageId?: string; approvalRequired?: boolean; reviewRequired?: boolean }[];
}

function OrgTemplateManager() {
  const { message } = App.useApp();
  const [templates, setTemplates] = useState<RequirementTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [form] = Form.useForm<TemplateFormValues>();

  const loadTemplates = useCallback(async () => {
    setLoading(true);
    try {
      setTemplates(await getTemplates(true));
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

  const handleToggleEnabled = async (tpl: RequirementTemplate, enabled: boolean) => {
    setTogglingId(tpl.id);
    try {
      await updateTemplate(tpl.id, { enabled });
      message.success(enabled ? `已启用 ${tpl.name}` : `已停用 ${tpl.name}`);
      await loadTemplates();
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setTogglingId(null);
    }
  };

  const columns: ColumnsType<RequirementTemplate> = [
    { title: '编码', dataIndex: 'code', width: 160 },
    { title: '名称', dataIndex: 'name', ellipsis: true },
    { title: '版本', dataIndex: 'version', width: 110 },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 90,
      render: (v: boolean, tpl) => (
        <Switch
          checked={v}
          loading={togglingId === tpl.id}
          checkedChildren="启用"
          unCheckedChildren="停用"
          onChange={(checked) => void handleToggleEnabled(tpl, checked)}
        />
      ),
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
      render: (v?: string) => (v ? fmtLocalTimeShort(v) : '-'),
    },
  ];

  return (
    <>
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
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          locale={{ emptyText: '暂无模板，点击右上角「新建模板」创建' }}
        />
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 16 }}>
          说明：本区块管理 org 的 RequirementTemplate（阶段列表 + 审批/评审开关），是「新建需求」下拉的
          数据源；驱动流程引擎的 FlowTemplate 请切到「流程模板（FlowTemplate）」标签页管理。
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
          <Form.Item label="阶段列表（审批/评审开关）" required style={{ marginBottom: 0 }}>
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
    </>
  );
}

// ===========================================================================
// flow 流程模板（FlowTemplate：CRUD + 发布流转）
// ===========================================================================

interface FlowNodeFormValue {
  stageId?: string;
  libraryRef?: string;
  mode?: 'ai' | 'manual' | 'skip';
  optional?: boolean;
  dependsOn?: string[];
  /** 阶段文档类型（批次3 #4）：上传页下拉数据源，可增删改 */
  docTypes?: FlowStageDocType[];
}

interface FlowTemplateFormValues {
  id?: string;
  version?: string;
  name: string;
  scope?: FlowTemplate['scope'];
  changelog?: string;
  nodes?: FlowNodeFormValue[];
}

/** 平台默认 8 节点结构（与 orc-config getDefaultGlobalTemplate 对齐，缺 prepare 依赖链即合法），
 *  新建草稿时预填，用户可改。 */
const DEFAULT_FLOW_NODES: FlowNodeFormValue[] = [
  { stageId: 'prepare', libraryRef: 'prepare', mode: 'manual', optional: false, dependsOn: [] },
  { stageId: 'requirement', libraryRef: 'requirement', mode: 'manual', optional: false, dependsOn: ['prepare'] },
  { stageId: 'architecture', libraryRef: 'architecture', mode: 'manual', optional: false, dependsOn: ['requirement'] },
  { stageId: 'test-strategy', libraryRef: 'test-strategy', mode: 'ai', optional: true, dependsOn: ['requirement'] },
  {
    stageId: 'test-case',
    libraryRef: 'test-case',
    mode: 'ai',
    optional: false,
    dependsOn: ['requirement', 'architecture', 'test-strategy'],
  },
  { stageId: 'develop', libraryRef: 'develop', mode: 'ai', optional: false, dependsOn: ['architecture'] },
  {
    stageId: 'test',
    libraryRef: 'test',
    mode: 'ai',
    optional: false,
    dependsOn: ['develop', 'test-case'],
  },
  { stageId: 'document', libraryRef: 'document', mode: 'ai', optional: false, dependsOn: ['test'] },
];

const FLOW_STATUS_META: Record<FlowTemplateStatus, { color: string; label: string }> = {
  draft: { color: 'default', label: '草稿' },
  'in-review': { color: 'processing', label: '评审中' },
  active: { color: 'success', label: '已生效' },
  superseded: { color: 'warning', label: '已取代' },
};

const FLOW_SCOPE_LABELS: Record<FlowTemplate['scope'], string> = {
  global: '全局',
  team: '团队',
  project: '项目',
};

const FLOW_SCOPE_COLORS: Record<FlowTemplate['scope'], string> = {
  global: 'purple',
  team: 'blue',
  project: 'cyan',
};

/** 表单节点 → 契约节点（dependsOn 统一 waitFor=all；后端 parseFlowNodes 只做形状校验） */
function toFlowNodes(formNodes: FlowNodeFormValue[]): FlowTemplateNode[] {
  return formNodes
    .filter((n) => n.stageId?.trim() && n.libraryRef?.trim())
    .map((n) => ({
      stageId: n.stageId!.trim(),
      libraryRef: n.libraryRef!,
      dependsOn: (n.dependsOn ?? []).map((nodeId) => ({ nodeId, waitFor: 'all' as const })),
      ...(n.mode ? { mode: n.mode } : {}),
      ...(typeof n.optional === 'boolean' ? { optional: n.optional } : {}),
      ...(n.docTypes && n.docTypes.length > 0
        ? {
            docTypes: n.docTypes
              .filter((d) => d.key?.trim() && d.name?.trim())
              .map((d) => ({
                key: d.key!.trim(),
                name: d.name!.trim(),
                ...(d.required === true ? { required: true } : {}),
                ...(d.audience !== undefined ? { audience: d.audience } : {}),
              })),
          }
        : {}),
    }));
}

/** 契约节点 → 表单节点（编辑回填） */
function fromFlowNodes(nodes: FlowTemplateNode[]): FlowNodeFormValue[] {
  return nodes.map((n) => ({
    stageId: n.stageId,
    libraryRef: n.libraryRef,
    ...(n.mode ? { mode: n.mode } : {}),
    ...(typeof n.optional === 'boolean' ? { optional: n.optional } : {}),
    dependsOn: n.dependsOn.map((d) => d.nodeId),
    ...(n.docTypes && n.docTypes.length > 0 ? { docTypes: n.docTypes.map((d) => ({ ...d })) } : {}),
  }));
}

/**
 * 阶段文档类型编辑器（受控组件，供 Form.Item 使用）：
 * value = FlowStageDocType[]；每一行 = 一个文档类型（key + name + 选填 required/audience），可增删改。
 */
function DocTypesEditor({
  value,
  onChange,
}: {
  value?: FlowStageDocType[];
  onChange?: (next: FlowStageDocType[]) => void;
}) {
  const rows: FlowStageDocType[] = value ?? [];
  const set = (next: FlowStageDocType[]) => onChange?.(next);
  const updateRow = (index: number, patch: Partial<FlowStageDocType>) => {
    set(rows.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };
  const addRow = () => {
    set([...rows, { key: '', name: '', audience: 'both' }]);
  };
  const removeRow = (index: number) => set(rows.filter((_, i) => i !== index));

  return (
    <Space direction="vertical" size={4} style={{ display: 'flex' }}>
      {rows.length === 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          未配置 —— 上传页仅提供「default（通用）」类型。
        </Typography.Text>
      )}
      {rows.map((row, index) => (
        <Space key={index} align="baseline" wrap>
          <Input
            placeholder="类型 key（如 schema-doc）"
            style={{ width: 160 }}
            value={row.key}
            onChange={(e) => updateRow(index, { key: e.target.value })}
          />
          <Input
            placeholder="显示名（如 schema 文档）"
            style={{ width: 180 }}
            value={row.name}
            onChange={(e) => updateRow(index, { name: e.target.value })}
          />
          <Select
            style={{ width: 110 }}
            value={row.audience}
            placeholder="面向"
            onChange={(v) => updateRow(index, { audience: v })}
            options={[
              { label: 'AI', value: 'ai' },
              { label: '给人', value: 'human' },
              { label: '两者', value: 'both' },
            ]}
          />
          <Checkbox
            checked={row.required === true}
            onChange={(e) => updateRow(index, { required: e.target.checked })}
          >
            必填
          </Checkbox>
          <Button size="small" danger onClick={() => removeRow(index)}>
            删除
          </Button>
        </Space>
      ))}
      <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={addRow} style={{ width: 200 }}>
        添加文档类型
      </Button>
    </Space>
  );
}

function FlowTemplateManager() {
  const { message } = App.useApp();
  const [templates, setTemplates] = useState<FlowTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  /** null = 新建草稿；非 null = 编辑该版本行（id/version 锁定） */
  const [editing, setEditing] = useState<FlowTemplate | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<FlowTemplateFormValues>();
  const watchedNodes = Form.useWatch('nodes', form) ?? [];

  const loadFlowTemplates = useCallback(async () => {
    setLoading(true);
    try {
      setTemplates(await getFlowTemplates());
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void loadFlowTemplates();
  }, [loadFlowTemplates]);

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({
      version: 'v1.0.0',
      scope: 'team',
      nodes: DEFAULT_FLOW_NODES,
    });
    setEditorOpen(true);
  };

  const openEdit = (tpl: FlowTemplate) => {
    setEditing(tpl);
    form.resetFields();
    form.setFieldsValue({
      id: tpl.id,
      version: tpl.version,
      name: tpl.name,
      scope: tpl.scope,
      changelog: tpl.changelog,
      nodes: fromFlowNodes(tpl.nodes),
    });
    setEditorOpen(true);
  };

  const handleSave = async () => {
    let values: FlowTemplateFormValues;
    try {
      values = (await form.validateFields()) as FlowTemplateFormValues;
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    const nodes = toFlowNodes(values.nodes ?? []);
    if (nodes.length === 0) {
      message.warning('至少添加一个阶段节点');
      return;
    }
    const stageIds = nodes.map((n) => n.stageId);
    if (new Set(stageIds).size !== stageIds.length) {
      message.warning('阶段 stageId 不能重复');
      return;
    }
    setSaving(true);
    try {
      if (editing !== null) {
        await updateFlowTemplate(editing.id, {
          version: editing.version,
          ...(values.name?.trim() ? { name: values.name.trim() } : {}),
          ...(values.scope ? { scope: values.scope } : {}),
          nodes,
          ...(values.changelog?.trim() ? { changelog: values.changelog.trim() } : {}),
        });
        message.success('模板已更新');
      } else {
        await createFlowTemplate({
          ...(values.id?.trim() ? { id: values.id.trim() } : {}),
          ...(values.version?.trim() ? { version: values.version.trim() } : {}),
          name: values.name.trim(),
          ...(values.scope ? { scope: values.scope } : {}),
          nodes,
          ...(values.changelog?.trim() ? { changelog: values.changelog.trim() } : {}),
        });
        message.success('草稿已保存');
      }
      setEditorOpen(false);
      await loadFlowTemplates();
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePublish = async (tpl: FlowTemplate) => {
    try {
      const result = await publishFlowTemplate(tpl.id, tpl.version);
      message.success(`已发布：${tpl.id}@${tpl.version} → ${FLOW_STATUS_META[result.status].label}`);
      await loadFlowTemplates();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  const handleDelete = async (tpl: FlowTemplate) => {
    try {
      const result = await deleteFlowTemplate(tpl.id, tpl.version);
      message.success(`已删除 ${tpl.id}@${tpl.version}（${result.deleted} 行）`);
      await loadFlowTemplates();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  /** 可依赖的节点 stageId 列表：仅取已填的非空 stageId（去重），顺序 = 节点列表顺序；
   *  具体某行的可选项由渲染处按行号截取（slice(0, name)），只允许依赖排在当前节点之前的节点。 */
  const nodeIdOptions = [...new Set(
    (watchedNodes as FlowNodeFormValue[])
      .map((n) => n?.stageId?.trim())
      .filter((id): id is string => Boolean(id)),
  )];

  const columns: ColumnsType<FlowTemplate> = [
    { title: '模板 id', dataIndex: 'id', width: 180 },
    { title: '版本', dataIndex: 'version', width: 90 },
    { title: '名称', dataIndex: 'name', ellipsis: true },
    {
      title: '范围',
      dataIndex: 'scope',
      width: 80,
      render: (v: FlowTemplate['scope']) => <Tag color={FLOW_SCOPE_COLORS[v]}>{FLOW_SCOPE_LABELS[v]}</Tag>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (v: FlowTemplateStatus) => <Tag color={FLOW_STATUS_META[v].color}>{FLOW_STATUS_META[v].label}</Tag>,
    },
    {
      title: '阶段',
      key: 'nodes',
      width: 120,
      render: (_, tpl) => (
        <Tooltip title={tpl.nodes.map((n) => n.stageId).join(' → ')}>
          <Typography.Text type="secondary">{tpl.nodes.length} 个节点</Typography.Text>
        </Tooltip>
      ),
    },
    {
      title: '更新时间',
      dataIndex: 'updatedAt',
      width: 170,
      render: (v?: string) => (v ? fmtLocalTimeShort(v) : '-'),
    },
    {
      title: '操作',
      key: 'actions',
      width: 200,
      render: (_, tpl) => (
        <Space>
          <Button size="small" onClick={() => openEdit(tpl)}>
            编辑
          </Button>
          <Tooltip
            title={
              tpl.status === 'active'
                ? '已生效，不可重复发布'
                : tpl.status === 'superseded'
                  ? '已取代，不可再发布'
                  : tpl.status === 'in-review'
                    ? '发布为 active（前置 F-1005 校验）'
                    : '提交评审（draft → in-review）'
            }
          >
            <Button
              size="small"
              type="primary"
              ghost
              disabled={tpl.status === 'active' || tpl.status === 'superseded'}
              onClick={() => void handlePublish(tpl)}
            >
              发布
            </Button>
          </Tooltip>
          <Popconfirm
            title="删除该版本？"
            description={`${tpl.id}@${tpl.version} 将被物理删除（不可恢复）`}
            onConfirm={() => void handleDelete(tpl)}
            okText="删除"
            cancelText="取消"
          >
            <Button size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <>
      <Card
        title="流程模板（FlowTemplate）"
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} onClick={() => void loadFlowTemplates()}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新建草稿
            </Button>
          </Space>
        }
      >
        <Table<FlowTemplate>
          rowKey={(r) => `${r.id}@${r.version}`}
          loading={loading}
          columns={columns}
          dataSource={templates}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          locale={{ emptyText: '暂无流程模板，点击右上角「新建草稿」创建' }}
        />
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 16 }}>
          说明：FlowTemplate 是真正驱动流程引擎的模板（DAG 节点 + 依赖边）。状态只经发布流转：
          draft → in-review → active（旧 active 自动转 superseded）；in-review → active 前执行
          F-1005 校验（无环 / 必做阶段齐备 / 连通），校验不过不允许发布。
        </Typography.Text>
      </Card>

      <Modal
        title={editing === null ? '新建流程模板草稿' : `编辑流程模板 ${editing.id}@${editing.version}`}
        open={editorOpen}
        onOk={() => void handleSave()}
        confirmLoading={saving}
        onCancel={() => setEditorOpen(false)}
        okText={editing === null ? '保存草稿' : '保存'}
        width={860}
      >
        <Form form={form} layout="vertical">
          <Space size="middle" style={{ display: 'flex' }} align="start">
            <Form.Item
              name="id"
              label="模板 id"
              rules={[{ required: editing === null, message: 'id 必填（可留空自动生成）' }]}
              style={{ flex: 1 }}
            >
              <Input
                placeholder="如 team/qa / dlc/flight（留空自动生成 flow/{uuid}）"
                disabled={editing !== null}
              />
            </Form.Item>
            <Form.Item
              name="version"
              label="版本"
              rules={[{ required: editing === null, message: '版本必填' }]}
              style={{ width: 150 }}
            >
              <Input placeholder="v1.0.0" disabled={editing !== null} />
            </Form.Item>
            <Form.Item name="scope" label="范围" style={{ width: 110 }}>
              <Select
                options={(
                  ['global', 'team', 'project'] as FlowTemplate['scope'][]
                ).map((s) => ({ label: FLOW_SCOPE_LABELS[s], value: s }))}
              />
            </Form.Item>
          </Space>
          <Form.Item name="name" label="模板名称" rules={[{ required: true, message: '名称必填' }]}>
            <Input placeholder="如 机票发布流程 / 精简流程" />
          </Form.Item>
          <Form.Item name="changelog" label="变更说明">
            <Input.TextArea rows={1} placeholder="可选：本次变更说明（随版本生效）" />
          </Form.Item>
          <Form.Item label="阶段节点（DAG：stageId + 阶段库引用 + 依赖；每阶段可配置文档类型 docTypes）" required style={{ marginBottom: 0 }}>
            <Form.List name="nodes">
              {(fields, { add, remove }) => (
                <Space direction="vertical" size="small" style={{ display: 'flex' }}>
                  {fields.map(({ key, name, ...restField }) => (
                    <div
                      key={key}
                      style={{
                        border: '1px dashed #d9d9d9',
                        borderRadius: 6,
                        padding: '8px 12px 4px',
                        width: '100%',
                      }}
                    >
                      <Space align="baseline" wrap>
                        <Form.Item
                          {...restField}
                          name={[name, 'stageId']}
                          rules={[{ required: true, message: 'stageId 必填' }]}
                          style={{ marginBottom: 8 }}
                        >
                          <Select
                            style={{ width: 140 }}
                            placeholder="选择阶段"
                            options={STAGE_IDS.map((id) => ({ label: stageLabel(id), value: id }))}
                          />
                        </Form.Item>
                        <Form.Item
                          {...restField}
                          name={[name, 'libraryRef']}
                          rules={[{ required: true, message: '选阶段库' }]}
                          style={{ marginBottom: 8 }}
                        >
                          <Select
                            style={{ width: 150 }}
                            placeholder="阶段库"
                            options={FLOW_LIBRARY_IDS.map((id) => ({
                              label: FLOW_LIBRARY_LABELS[id],
                              value: id,
                            }))}
                          />
                        </Form.Item>
                        <Form.Item {...restField} name={[name, 'mode']} style={{ marginBottom: 8 }}>
                          <Select
                            style={{ width: 110 }}
                            placeholder="模式"
                            options={[
                              { label: 'AI', value: 'ai' },
                              { label: '人工', value: 'manual' },
                              { label: '跳过', value: 'skip' },
                            ]}
                          />
                        </Form.Item>
                        <Form.Item
                          {...restField}
                          name={[name, 'optional']}
                          valuePropName="checked"
                          style={{ marginBottom: 8 }}
                        >
                          <Switch checkedChildren="可选" unCheckedChildren="必做" />
                        </Form.Item>
                        <Form.Item
                          {...restField}
                          name={[name, 'dependsOn']}
                          style={{ marginBottom: 8, minWidth: 180 }}
                        >
                          <Select
                            mode="multiple"
                            style={{ width: 200 }}
                            placeholder="依赖（waitFor=all）"
                            options={nodeIdOptions.slice(0, name).map((id) => ({ label: stageLabel(id), value: id }))}
                          />
                        </Form.Item>
                        <Button size="small" danger onClick={() => remove(name)}>
                          删除
                        </Button>
                      </Space>
                      <Form.Item
                        {...restField}
                        name={[name, 'docTypes']}
                        label="本阶段需上传的文档类型（可增删改）"
                        style={{ marginBottom: 8 }}
                      >
                        <DocTypesEditor />
                      </Form.Item>
                    </div>
                  ))}
                  <Button type="dashed" block onClick={() => add({ mode: 'ai' })} icon={<PlusOutlined />}>
                    添加节点
                  </Button>
                </Space>
              )}
            </Form.List>
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}

// ===========================================================================

export default function Config() {
  return (
    <Tabs
      defaultActiveKey="org"
      items={[
        {
          key: 'org',
          label: '流程模板（org）',
          children: <OrgTemplateManager />,
        },
        {
          key: 'flow',
          label: '流程模板（FlowTemplate）',
          children: <FlowTemplateManager />,
        },
        {
          key: 'gate',
          label: '门禁配置单元',
          children: <GateProfileManager />,
        },
      ]}
    />
  );
}
