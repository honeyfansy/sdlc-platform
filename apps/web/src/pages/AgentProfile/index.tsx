/**
 * Agent Profile 配置页：profile 目录 + 全局默认 + 解析预览（当前生效）。
 *
 * 选择语义（v2 设计）：单值无歧义链 人工(本次) > 需求×阶段 > 团队默认 > 全局默认；
 * 本页提供「目录维护 + 全局默认 + 解析预览」三块；团队默认/需求×阶段 在需求/团队页就近配。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  App,
  Button,
  Card,
  Form,
  Input,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  getAgentProfileDefaults,
  listAgentProfiles,
  resolveAgentProfile,
  setGlobalDefault,
  upsertAgentProfile,
  type AgentProfileDef,
  type AgentProfileResolution,
} from '@/services/agent-profile';
import { getErrorMessage } from '@/utils/error';

const AI_STAGES = [
  { value: 'test-strategy', label: '测试策略' },
  { value: 'test-case', label: '测试用例' },
  { value: 'develop', label: '开发' },
  { value: 'code-review', label: '代码评审' },
  { value: 'test', label: '测试执行' },
  { value: 'document', label: '文档归档' },
];

export default function AgentProfilePage() {
  const { message } = App.useApp();
  const [profiles, setProfiles] = useState<AgentProfileDef[]>([]);
  const [globalDefault, setGlobalDefault] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [savingGlobal, setSavingGlobal] = useState(false);
  const [resolveInput, setResolveInput] = useState<{ projectId: string; stageId: string }>({
    projectId: '',
    stageId: 'develop',
  });
  const [resolution, setResolution] = useState<AgentProfileResolution | null | undefined>(undefined);
  const [form] = Form.useForm();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ps, defs] = await Promise.all([listAgentProfiles(), getAgentProfileDefaults()]);
      setProfiles(ps);
      setGlobalDefault(defs.globalDefaultProfileId);
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const onAdd = async (values: Omit<AgentProfileDef, 'agentId'>) => {
    try {
      await upsertAgentProfile({ ...values, agentId: 'openhands' });
      message.success(`已保存 profile ${values.profileId}`);
      form.resetFields();
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  const onSaveGlobal = async (profileId: string) => {
    setSavingGlobal(true);
    try {
      await setGlobalDefault(profileId);
      setGlobalDefault(profileId);
      message.success('全局默认已更新');
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setSavingGlobal(false);
    }
  };

  const onResolve = async () => {
    if (!resolveInput.projectId) {
      message.warning('请输入 projectId');
      return;
    }
    try {
      setResolution(await resolveAgentProfile(resolveInput.projectId, resolveInput.stageId));
    } catch (err) {
      message.error(getErrorMessage(err));
      setResolution(null);
    }
  };

  const columns: ColumnsType<AgentProfileDef> = [
    { title: 'profileId', dataIndex: 'profileId', key: 'profileId' },
    { title: 'agent（执行体）', dataIndex: 'agentId', key: 'agentId', width: 160 },
    { title: 'model（模型）', dataIndex: 'modelId', key: 'modelId' },
  ];

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card title="Agent Profile 目录（agent + model 原子绑定）">
        <Table<AgentProfileDef>
          rowKey="profileId"
          size="small"
          loading={loading}
          columns={columns}
          dataSource={profiles}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
        />
        <Form<Omit<AgentProfileDef, 'agentId'>>
          form={form}
          layout="inline"
          style={{ marginTop: 16 }}
          onFinish={onAdd}
        >
          <Form.Item name="profileId" label="profileId" rules={[{ required: true }]}>
            <Input placeholder="如 openhands-deepseek-v4-pro" style={{ width: 240 }} />
          </Form.Item>
          <Form.Item name="modelId" label="model" rules={[{ required: true }]}>
            <Input placeholder="openai/deepseek-v4-pro#oai" style={{ width: 240 }} />
          </Form.Item>
          <Form.Item>
            <Button type="primary" htmlType="submit">
              新增/更新
            </Button>
          </Form.Item>
        </Form>
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
          agent 固定为 openhands，只配置 model。
        </Typography.Text>
      </Card>

      <Card title="全局默认（不配时回落这里，页面常驻可见）">
        <Space wrap>
          <Select
            style={{ width: 280 }}
            value={globalDefault || undefined}
            placeholder="选择全局默认 profile"
            options={profiles.map((p) => ({ value: p.profileId, label: p.profileId }))}
            onChange={onSaveGlobal}
            loading={savingGlobal}
          />
          <Typography.Text type="secondary">
            团队默认 / 需求×阶段 在需求或团队页就近配置；优先级：人工(本次) &gt; 需求×阶段 &gt; 团队 &gt; 全局。
          </Typography.Text>
        </Space>
      </Card>

      <Card title="解析预览（当前生效：这个需求×阶段会用哪个 profile）">
        <Space wrap>
          <Input
            placeholder="projectId / 需求ID"
            style={{ width: 200 }}
            value={resolveInput.projectId}
            onChange={(e) => setResolveInput((s) => ({ ...s, projectId: e.target.value }))}
          />
          <Select
            style={{ width: 160 }}
            value={resolveInput.stageId}
            options={AI_STAGES}
            onChange={(v) => setResolveInput((s) => ({ ...s, stageId: v }))}
          />
          <Button type="primary" onClick={() => void onResolve()}>
            解析
          </Button>
        </Space>
        {resolution === undefined ? null : resolution === null ? (
          <div style={{ marginTop: 12 }}>
            <Typography.Text type="secondary">（无解析结果 / 未命中，回落 env 默认）</Typography.Text>
          </div>
        ) : (
          <Space size={6} wrap style={{ marginTop: 12 }}>
            <Tag color="geekblue">{resolution.profileId}</Tag>
            <Tag>{resolution.agentId}</Tag>
            <Tag>{resolution.modelId}</Tag>
          </Space>
        )}
      </Card>
    </Space>
  );
}
