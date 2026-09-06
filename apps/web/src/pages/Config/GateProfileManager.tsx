import { useCallback, useEffect, useState } from 'react';
import {
  App,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { getErrorMessage } from '@/utils/error';
import { stageLabel, STAGE_IDS } from '@/utils/stages';
import { getFlowTemplates, type FlowTemplate } from '@/services/org';
import {
  createGateProfile,
  deleteGateProfile,
  deleteGateProfileBinding,
  getGateMeta,
  listGateProfileBindings,
  listGateProfiles,
  saveGateProfileBinding,
  updateGateProfile,
  type GateConfig,
  type GateMeta,
  type GateProfile,
  type GateProfileBinding,
} from '@/services/gate-profile';

/** 选值编码：`${id}@@${version}`（id/version 本身不含 @@） */
const SEP = '@@';

function profileLabel(p: GateProfile): string {
  return `${p.id}@${p.version}`;
}

function gatesSummary(g: GateConfig | undefined): string {
  if (g === undefined) return '—';
  const parts: string[] = [];
  if (g.l1?.schema) parts.push(`L1:${g.l1.schema}`);
  if (g.l2?.rules?.length) parts.push(`L2:${g.l2.rules.join(',')}`);
  if (g.l3) parts.push(`L3:${g.l3.evaluatorRef}(${g.l3.mode})`);
  return parts.length > 0 ? parts.join(' ') : '—';
}

export default function GateProfileManager() {
  const { message } = App.useApp();
  const [meta, setMeta] = useState<GateMeta>({ l1Schemas: [], l2Rules: [], l3EvaluatorRefs: [] });
  const [profiles, setProfiles] = useState<GateProfile[]>([]);
  const [loading, setLoading] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<GateProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();

  // 绑定编辑
  const [templates, setTemplates] = useState<FlowTemplate[]>([]);
  const [selTemplate, setSelTemplate] = useState<string | undefined>();
  const [selStage, setSelStage] = useState<string>('requirement');
  const [selProfile, setSelProfile] = useState<string | undefined>();
  const [selProfileVersion, setSelProfileVersion] = useState<string | undefined>();
  const [bindings, setBindings] = useState<GateProfileBinding[]>([]);
  const [bindingsLoading, setBindingsLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [m, ps, ts] = await Promise.all([getGateMeta(), listGateProfiles(), getFlowTemplates()]);
      setMeta(m);
      setProfiles(ps);
      setTemplates(ts);
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const reloadBindings = useCallback(
    async (templateId: string, templateVersion: string) => {
      setBindingsLoading(true);
      try {
        setBindings(await listGateProfileBindings(templateId, templateVersion));
      } catch (err) {
        message.error(getErrorMessage(err));
      } finally {
        setBindingsLoading(false);
      }
    },
    [message],
  );

  useEffect(() => {
    if (selTemplate === undefined) {
      setBindings([]);
      return;
    }
    const [id, version] = selTemplate.split(SEP);
    if (id && version) void reloadBindings(id, version);
  }, [selTemplate, reloadBindings]);

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    setEditorOpen(true);
  };

  const openEdit = (p: GateProfile) => {
    setEditing(p);
    form.setFieldsValue({
      id: p.id,
      version: p.version,
      name: p.name,
      scope: p.scope,
      description: p.description,
      l1Schema: p.gates.l1?.schema,
      l2Rules: p.gates.l2?.rules ?? [],
      l3EvaluatorRef: p.gates.l3?.evaluatorRef,
      l3Mode: p.gates.l3?.mode ?? 'shadow',
    });
    setEditorOpen(true);
  };

  const buildGates = (values: Record<string, unknown>): GateConfig => {
    const gates: GateConfig = {};
    if (typeof values.l1Schema === 'string' && values.l1Schema.trim() !== '') {
      gates.l1 = { schema: values.l1Schema.trim() };
    }
    const rules = (values.l2Rules as string[] | undefined)?.map((r) => r.trim()).filter((r) => r !== '');
    if (rules && rules.length > 0) gates.l2 = { rules };
    if (typeof values.l3EvaluatorRef === 'string' && values.l3EvaluatorRef.trim() !== '') {
      gates.l3 = {
        evaluatorRef: values.l3EvaluatorRef.trim(),
        mode: values.l3Mode === 'block' ? 'block' : 'shadow',
      };
    }
    if (gates.l1 === undefined && gates.l2 === undefined && gates.l3 === undefined) {
      throw Object.assign(new Error('门禁配置至少需含 L1/L2/L3 之一'), { statusCode: 400 });
    }
    return gates;
  };

  const handleSave = async () => {
    let values: Record<string, unknown>;
    try {
      values = (await form.validateFields()) as Record<string, unknown>;
    } catch {
      return;
    }
    let gates: GateConfig;
    try {
      gates = buildGates(values);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '门禁配置不完整');
      return;
    }
    const payload = {
      id: String(values.id).trim(),
      version: String(values.version).trim(),
      name: String(values.name).trim(),
      scope: values.scope === 'org' ? ('org' as const) : ('platform' as const),
      description: typeof values.description === 'string' ? values.description.trim() : undefined,
      gates,
    };
    setSaving(true);
    try {
      if (editing === null) {
        await createGateProfile(payload);
        message.success('配置单元已创建');
      } else {
        await updateGateProfile(editing.id, payload);
        message.success('配置单元已更新');
      }
      setEditorOpen(false);
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: GateProfile) => {
    try {
      await deleteGateProfile(p.id, p.version);
      message.success('已删除');
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  const handleSaveBinding = async () => {
    if (selTemplate === undefined || selProfile === undefined) {
      message.warning('请选择模板与配置单元');
      return;
    }
    const [tid, tver] = selTemplate.split(SEP);
    const [pid, pver] = selProfile.split(SEP);
    try {
      await saveGateProfileBinding(tid, tver, selStage, {
        profileId: pid,
        ...(selProfileVersion ? { profileVersion: selProfileVersion } : { profileVersion: pver }),
      });
      message.success('绑定已保存（生效于项目快照 mergeAndLock 时）');
      await reloadBindings(tid, tver);
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  const handleDeleteBinding = async (b: GateProfileBinding) => {
    try {
      await deleteGateProfileBinding(b.templateId, b.templateVersion, b.stageId);
      message.success('绑定已删除');
      await reloadBindings(b.templateId, b.templateVersion);
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  const profileColumns: ColumnsType<GateProfile> = [
    { title: 'id', dataIndex: 'id', width: 180 },
    { title: '版本', dataIndex: 'version', width: 110 },
    { title: '名称', dataIndex: 'name', ellipsis: true },
    {
      title: '范围',
      dataIndex: 'scope',
      width: 90,
      render: (v: GateProfile['scope']) => <Tag color={v === 'platform' ? 'blue' : 'default'}>{v}</Tag>,
    },
    {
      title: '门禁（L1/L2/L3）',
      key: 'gates',
      ellipsis: true,
      render: (_, p) => <Typography.Text type="secondary">{gatesSummary(p.gates)}</Typography.Text>,
    },
    {
      title: '操作',
      key: 'action',
      width: 150,
      render: (_, p) => (
        <Space>
          <a onClick={() => openEdit(p)}>编辑</a>
          <Popconfirm title="删除该版本？" onConfirm={() => void handleDelete(p)}>
            <a style={{ color: '#cf1322' }}>删除</a>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const bindingColumns: ColumnsType<GateProfileBinding> = [
    { title: '阶段', dataIndex: 'stageId', width: 140, render: (v: string) => stageLabel(v) },
    { title: '配置单元', key: 'profile', render: (_, b) => `${b.profileId}${b.profileVersion ? `@${b.profileVersion}` : '（最新）'}` },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_, b) => (
        <Popconfirm title="删除该阶段绑定？" onConfirm={() => void handleDeleteBinding(b)}>
          <a style={{ color: '#cf1322' }}>解绑</a>
        </Popconfirm>
      ),
    },
  ];

  return (
    <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
      <Card
        title="门禁配置单元（GateProfile：多模板复用的 L1/L2/L3 配置）"
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新建配置单元
            </Button>
          </Space>
        }
      >
        <Table<GateProfile>
          rowKey={(r) => `${r.id}@${r.version}`}
          loading={loading}
          columns={profileColumns}
          dataSource={profiles}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
        />
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 12 }}>
          说明：配置单元是"一套 L1/L2/L3 配置"的版本化对象；多个流程模板的同一阶段可绑定到同一配置单元，
          改一处、多处生效（或锁定 profileVersion 引用）。项目快照在 mergeAndLock 时展开并只严不松合并。
        </Typography.Text>
      </Card>

      <Card title="模板阶段绑定（把配置单元应用到某个流程模板的某个阶段）">
        <Space wrap>
          <Select
            style={{ width: 340 }}
            placeholder="选择流程模板（id@version）"
            value={selTemplate}
            onChange={setSelTemplate}
            options={templates.map((t) => ({ label: `${t.id}@${t.version}（${t.name}）`, value: `${t.id}${SEP}${t.version}` }))}
            showSearch
            optionFilterProp="label"
          />
          <Select
            style={{ width: 150 }}
            value={selStage}
            onChange={setSelStage}
            options={STAGE_IDS.map((id) => ({ label: stageLabel(id), value: id }))}
          />
          <Select
            style={{ width: 260 }}
            placeholder="选择配置单元"
            value={selProfile}
            onChange={(v) => {
              setSelProfile(v);
              setSelProfileVersion(undefined);
            }}
            options={profiles.map((p) => ({ label: `${p.name}（${profileLabel(p)}）`, value: `${p.id}${SEP}${p.version}` }))}
            showSearch
            optionFilterProp="label"
          />
          <Input
            style={{ width: 140 }}
            placeholder="profileVersion（可空=最新）"
            value={selProfileVersion}
            onChange={(e) => setSelProfileVersion(e.target.value)}
          />
          <Button type="primary" onClick={() => void handleSaveBinding()}>
            保存绑定
          </Button>
        </Space>
        <Table<GateProfileBinding>
          style={{ marginTop: 12 }}
          rowKey={(r) => r.stageId}
          loading={bindingsLoading}
          columns={bindingColumns}
          dataSource={bindings}
          pagination={false}
          locale={{ emptyText: '该模板暂无阶段绑定' }}
        />
      </Card>

      <Modal
        title={editing === null ? '新建门禁配置单元' : `编辑配置单元 ${editing.id}@${editing.version}`}
        open={editorOpen}
        onOk={() => void handleSave()}
        confirmLoading={saving}
        onCancel={() => setEditorOpen(false)}
        width={720}
      >
        <Form form={form} layout="vertical">
          <Space size="middle" style={{ display: 'flex' }} align="start">
            <Form.Item name="id" label="id" rules={[{ required: true, message: 'id 必填' }]} style={{ flex: 1 }}>
              <Input placeholder="如 req-standard" disabled={editing !== null} />
            </Form.Item>
            <Form.Item name="version" label="版本" rules={[{ required: true, message: '版本必填' }]} style={{ width: 140 }}>
              <Input placeholder="v1.0.0" disabled={editing !== null} />
            </Form.Item>
            <Form.Item name="scope" label="范围" style={{ width: 120 }}>
              <Select
                options={[
                  { label: '平台', value: 'platform' },
                  { label: '组织', value: 'org' },
                ]}
              />
            </Form.Item>
          </Space>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '名称必填' }]}>
            <Input placeholder="如 需求标准门禁" />
          </Form.Item>
          <Form.Item name="description" label="说明">
            <Input placeholder="可选" />
          </Form.Item>
          <Form.Item name="l1Schema" label="L1 规范 schema（额外校验，可空）">
            <Select allowClear placeholder="选用已注册 schema" options={meta.l1Schemas.map((s) => ({ label: s, value: s }))} />
          </Form.Item>
          <Form.Item name="l2Rules" label="L2 规则（可多选/自定义参数，如 ac-mapping-coverage:90,70）">
            <Select mode="tags" placeholder="选择或输入规则" options={meta.l2Rules.map((r) => ({ label: r, value: r }))} />
          </Form.Item>
          <Space size="middle" style={{ display: 'flex' }} align="start">
            <Form.Item name="l3EvaluatorRef" label="L3 evaluatorRef（可空）" style={{ flex: 1 }}>
              <Select allowClear placeholder="选用评估器" options={meta.l3EvaluatorRefs.map((r) => ({ label: r, value: r }))} />
            </Form.Item>
            <Form.Item name="l3Mode" label="L3 模式" style={{ width: 140 }}>
              <Select
                options={[
                  { label: 'shadow（只标记）', value: 'shadow' },
                  { label: 'block（命中阻断）', value: 'block' },
                ]}
              />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </Space>
  );
}
