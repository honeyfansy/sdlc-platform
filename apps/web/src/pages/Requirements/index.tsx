import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  App,
  Button,
  Card,
  Drawer,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { history } from '@umijs/max';
import {
  createRequirement,
  getApprovals,
  getRequirement,
  getRequirementsPage,
  getTeamMembers,
  getTemplates,
  getUsers,
  startRequirement,
  submitApproval,
  type Requirement,
  type RequirementTemplate,
  type StageApprovalStatus,
  type StageAssignmentInput,
  type TeamMember,
  type User,
} from '@/services/org';
import { loadCurrentUser } from '@/utils/auth';
import { userLabel } from '@/utils/users';
import { STAGE_IDS, stageLabel } from '@/utils/stages';
import {
  listAgentProfiles,
  setRequirementStage,
  type AgentProfileDef,
} from '@/services/agent-profile';
import StageDocuments from '@/pages/StageDocuments';
import ValidationHistory from '@/pages/ValidationHistory';
import RequirementArtifacts from '@/pages/RequirementArtifacts';
import ApprovalTickets from '@/pages/ApprovalTickets';
import Approvals from '@/pages/Approvals';
import Dashboard from '@/pages/Dashboard';
import ReassignTab from './ReassignTab';

const LIFECYCLE_META: Record<string, { label: string; color: string }> = {
  draft: { label: '新建', color: 'default' },
  active: { label: '进行中', color: 'processing' },
  done: { label: '已完成', color: 'success' },
  archived: { label: '已归档', color: 'default' },
  cancelled: { label: '已取消', color: 'error' },
};

/** AI 执行阶段（可配 Agent Profile 模型；manual 阶段不跑 AI 不选）。 */
const AI_STAGES = new Set(['test-strategy', 'test-case', 'develop', 'code-review', 'test', 'document']);

function stagesFromTemplate(template?: RequirementTemplate): StageAssignmentInput[] {
  const stages = template?.stages ?? STAGE_IDS.map((stageId) => ({ stageId }));
  return stages.map((s) => ({
    stageId: s.stageId,
    ownerIds: [],
    approverIds: [],
    reviewRequired: 'reviewRequired' in s ? s.reviewRequired : false,
  }));
}

/** 需求列表：创建需求（选模板带出阶段、给每阶段选多人负责人/审批人）、启动、看进度。 */
export default function Requirements() {
  const { message } = App.useApp();
  const currentUser = useMemo(() => loadCurrentUser(), []);
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [reqTotal, setReqTotal] = useState(0);
  const [reqPage, setReqPage] = useState(1);
  const [reqPageSize, setReqPageSize] = useState(10);
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const [templates, setTemplates] = useState<RequirementTemplate[]>([]);
  const [stageAssignments, setStageAssignments] = useState<StageAssignmentInput[]>(
    stagesFromTemplate(),
  );
  const [approvalReq, setApprovalReq] = useState<Requirement>();
  const [approvals, setApprovals] = useState<StageApprovalStatus[]>([]);
  const [approvalComment, setApprovalComment] = useState('');
  /** 需求详情抽屉：当前打开详情的需求（undefined = 关闭）。 */
  const [detailReq, setDetailReq] = useState<Requirement>();
  /** 当前打开详情需求的团队成员（换人权限判定用；无团队 = 空数组）。 */
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [profiles, setProfiles] = useState<AgentProfileDef[]>([]);
  const [stageProfiles, setStageProfiles] = useState<Record<string, string>>({});

  useEffect(() => {
    getTemplates()
      .then(setTemplates)
      .catch(() => setTemplates([]));
    listAgentProfiles()
      .then(setProfiles)
      .catch(() => setProfiles([]));
  }, []);

  const loadRequirements = useCallback(async (page = 1, pageSize = 10) => {
    setLoading(true);
    try {
      const res = await getRequirementsPage(page, pageSize);
      setRequirements(res.items);
      setReqTotal(res.total);
      setReqPage(res.page);
      setReqPageSize(res.pageSize);
    } catch {
      setRequirements([]);
      setReqTotal(0);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadUsers = useCallback(async () => {
    try {
      setUsers(await getUsers());
    } catch {
      setUsers([]);
    }
  }, []);

  useEffect(() => {
    void loadRequirements();
    void loadUsers();
  }, [loadRequirements, loadUsers]);

  // 跨页跳转：`/requirements?openDetail=<需求ID>` 自动打开需求详情抽屉（含看板/产物/评审等 Tab）。
  useEffect(() => {
    const params = new URLSearchParams(history.location.search);
    const openId = params.get('openDetail');
    if (!openId) return;
    getRequirement(openId)
      .then((req) => {
        setDetailReq(req);
        // 清除参数，避免刷新重复弹窗 / URL 残留。
        params.delete('openDetail');
        const next = params.toString();
        history.replace(`${history.location.pathname}${next ? `?${next}` : ''}`);
      })
      .catch(() => message.error('未找到该需求，无法打开详情'));
    // 仅挂载时读取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 打开详情抽屉后，按需求团队拉团队成员（无团队则空数组）
  useEffect(() => {
    if (detailReq?.teamId) {
      getTeamMembers(detailReq.teamId)
        .then(setTeamMembers)
        .catch(() => setTeamMembers([]));
    } else {
      setTeamMembers([]);
    }
  }, [detailReq?.teamId]);

  /** 换人成功后：刷新需求列表 +（若评审抽屉已打开）刷新审批 pending。 */
  const handleReassigned = useCallback(() => {
    void loadRequirements();
    if (approvalReq) {
      getApprovals(approvalReq.id)
        .then(setApprovals)
        .catch(() => setApprovals([]));
    }
  }, [loadRequirements, approvalReq]);

  const memberOptions = useMemo(
    () => users.map((u) => ({ label: userLabel(u, users), value: u.id })),
    [users],
  );

  /** 姓名模糊搜索（大小写不敏感的子串匹配，支持中文名/英文名） */
  const nameFilterOption = (input: string, option?: { label?: unknown }) =>
    ((option?.label ?? '') as string).toLowerCase().includes(input.toLowerCase());

  const handleOpenCreate = () => {
    form.resetFields();
    form.setFieldValue('ownerId', currentUser?.id);
    const tpl = templates[0];
    form.setFieldValue('templateId', tpl?.id);
    setStageAssignments(stagesFromTemplate(tpl));
    setStageProfiles({});
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    const values = await form.validateFields();
    const validAssignments = stageAssignments.filter((s) => s.ownerIds.length > 0);
    if (validAssignments.length === 0) {
      message.warning('至少给一个阶段设置负责人');
      return;
    }
    setSaving(true);
    try {
      const created = await createRequirement({ ...values, stageAssignments: validAssignments });
      // 段 A：AI 阶段所选 Agent Profile 落到「需求×阶段」默认（未选阶段回落团队/全局默认）。
      const stageProfilePairs = Object.entries(stageProfiles).filter(([, pid]) => pid);
      await Promise.all(
        stageProfilePairs.map(([stageId, profileId]) =>
          setRequirementStage(created.projectId, stageId, profileId).catch(() => undefined),
        ),
      );
      message.success('需求已创建');
      setCreateOpen(false);
      void loadRequirements();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleStart = async (req: Requirement) => {
    try {
      const result = await startRequirement(req.id);
      message.success(
        result.alreadyRunning ? `已在运行（${result.workflowId}）` : `已启动（${result.workflowId}）`,
      );
      // 启动后打开需求详情（默认「看板」Tab）查看流程总览
      setDetailReq(req);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const openApprovals = async (req: Requirement) => {
    setApprovalReq(req);
    setApprovalComment('');
    try {
      setApprovals(await getApprovals(req.id));
    } catch {
      setApprovals([]);
    }
  };

  const handleApprove = async (stageId: string, decision: 'approve' | 'request-changes') => {
    if (!approvalReq || !currentUser) return;
    try {
      const result = await submitApproval(approvalReq.id, stageId, {
        approverId: currentUser.id,
        decision,
        comment: approvalComment || undefined,
      });
      if (decision === 'approve' && result.allApproved) {
        message.success('全票通过，已放行到下一阶段');
      } else if (decision === 'approve') {
        message.info(`已记录通过，还差 ${result.pending?.length ?? 0} 人`);
      } else {
        message.warning('已打回，阶段重新执行');
      }
      setApprovals(await getApprovals(approvalReq.id));
      setApprovalComment('');
      void loadRequirements();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const columns: ColumnsType<Requirement> = [
    { title: '标题', dataIndex: 'title', ellipsis: true },
    {
      title: '当前阶段',
      dataIndex: 'currentStage',
      width: 110,
      render: (v?: string) => (v ? stageLabel(v) : '未启动'),
    },
    {
      title: '状态',
      dataIndex: 'lifecycle',
      width: 90,
      render: (v: Requirement['lifecycle']) => {
        const meta = LIFECYCLE_META[v] ?? { label: v, color: 'default' };
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    { title: '优先级', dataIndex: 'priority', width: 80, render: (v?: string) => v ?? '-' },
    {
      title: '操作',
      key: 'action',
      width: 260,
      render: (_, req) => (
        <Space size={4}>
          {req.lifecycle === 'draft' && (
            <Button size="small" type="primary" onClick={() => void handleStart(req)}>
              启动
            </Button>
          )}
          <Button size="small" onClick={() => setDetailReq(req)}>
            详情
          </Button>
          {req.lifecycle === 'active' && req.currentStage && (
            <Button size="small" onClick={() => void openApprovals(req)}>
              评审
            </Button>
          )}
        </Space>
      ),
    },
  ];

  const stageColumns: ColumnsType<StageAssignmentInput> = [
    { title: '阶段', dataIndex: 'stageId', width: 110, render: (v: string) => stageLabel(v) },
    {
      title: '负责人（必须）',
      dataIndex: 'ownerIds',
      render: (_, row, index) => (
        <Select
          mode="multiple"
          style={{ width: '100%' }}
          placeholder="选负责人"
          showSearch
          optionFilterProp="label"
          filterOption={nameFilterOption}
          options={memberOptions}
          value={row.ownerIds}
          onChange={(v) =>
            setStageAssignments((prev) => prev.map((s, i) => (i === index ? { ...s, ownerIds: v } : s)))
          }
        />
      ),
    },
    {
      title: '审批人（填了才审批）',
      dataIndex: 'approverIds',
      render: (_, row, index) => (
        <Select
          mode="multiple"
          style={{ width: '100%' }}
          placeholder="选审批人（可空）"
          allowClear
          showSearch
          optionFilterProp="label"
          filterOption={nameFilterOption}
          options={memberOptions}
          value={row.approverIds}
          onChange={(v) =>
            setStageAssignments((prev) => prev.map((s, i) => (i === index ? { ...s, approverIds: v } : s)))
          }
        />
      ),
    },
    {
      title: 'AI 模型（可选）',
      dataIndex: 'stageId',
      width: 220,
      render: (v: string) =>
        AI_STAGES.has(v) ? (
          <Select
            allowClear
            style={{ width: '100%' }}
            placeholder="沿用默认"
            value={stageProfiles[v]}
            options={profiles.map((p) => ({ value: p.profileId, label: p.profileId }))}
            onChange={(pv) => setStageProfiles((prev) => ({ ...prev, [v]: pv }))}
          />
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: '机器阶段要 review',
      dataIndex: 'reviewRequired',
      width: 130,
      render: (_, row, index) => (
        <Switch
          checked={row.reviewRequired}
          onChange={(v) =>
            setStageAssignments((prev) => prev.map((s, i) => (i === index ? { ...s, reviewRequired: v } : s)))
          }
        />
      ),
    },
  ];

  return (
    <Card
      title="需求"
      extra={
        <Space>
          <Button type="primary" onClick={handleOpenCreate}>
            创建需求
          </Button>
        </Space>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        当前用户：{currentUser ? userLabel(currentUser, users) : '未登录'}（{currentUser ? '本地账号' : '请先登录'}）
      </Typography.Paragraph>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={requirements}
        loading={loading}
        pagination={{
          current: reqPage,
          pageSize: reqPageSize,
          total: reqTotal,
          showSizeChanger: true,
          showTotal: (t) => `共 ${t} 条`,
          onChange: (page, pageSize) => void loadRequirements(page, pageSize),
        }}
      />

      <Modal
        title="创建需求"
        open={createOpen}
        onOk={() => void handleCreate()}
        onCancel={() => setCreateOpen(false)}
        confirmLoading={saving}
        width={860}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="templateId" label="流程模板" rules={[{ required: true, message: '选模板' }]}>
            <Select
              style={{ width: 320 }}
              options={templates.map((t) => ({ label: `${t.name}（${t.code}@${t.version}）`, value: t.id }))}
              onChange={(id) => {
                const tpl = templates.find((t) => t.id === id);
                setStageAssignments(stagesFromTemplate(tpl));
              }}
            />
          </Form.Item>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '标题必填' }]}>
            <Input placeholder="需求标题" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={2} placeholder="这个需求要做什么" />
          </Form.Item>
          <Space size="large" style={{ display: 'flex' }} wrap>
            <Form.Item name="ownerId" label="需求负责人" rules={[{ required: true }]}>
              <Select
                style={{ width: 200 }}
                options={memberOptions}
                placeholder="选负责人"
                showSearch
                optionFilterProp="label"
                filterOption={nameFilterOption}
              />
            </Form.Item>
            <Form.Item name="priority" label="优先级">
              <Select
                style={{ width: 120 }}
                allowClear
                options={['高', '中', '低'].map((p) => ({ label: p, value: p }))}
              />
            </Form.Item>
          </Space>
        </Form>
        <Typography.Title level={5} style={{ marginTop: 8 }}>
          各阶段负责人 / 审批人
        </Typography.Title>
        <Table
          rowKey="stageId"
          size="small"
          columns={stageColumns}
          dataSource={stageAssignments}
          pagination={false}
        />
      </Modal>

      <Drawer
        title={approvalReq ? `评审 — ${approvalReq.title}` : '评审'}
        open={!!approvalReq}
        onClose={() => setApprovalReq(undefined)}
        width={560}
      >
        {approvalReq && (
          <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
            <Typography.Text type="secondary">
              当前阶段：{approvalReq.currentStage ? stageLabel(approvalReq.currentStage) : '未启动'}
            </Typography.Text>
            {approvals.map((a) => {
              const isCurrent = a.stageId === approvalReq.currentStage;
              const canAct =
                isCurrent && currentUser !== null && a.approvers.includes(currentUser.id);
              const nameOf = (id: string) => {
                const u = users.find((x) => x.id === id);
                if (u) return userLabel(u, users);
                // 悬空 id（历史/测试数据、用户已删除）不再裸显 UUID，标注为未知用户并保留短 id 便于排查
                return `未知用户（${id.slice(0, 8)}…）`;
              };
              return (
                <Card key={a.stageId} size="small" title={stageLabel(a.stageId)}>
                  <Space direction="vertical" size={4} style={{ display: 'flex' }}>
                    <Typography.Text>
                      确认人：{a.approvers.map(nameOf).join('、')}
                    </Typography.Text>
                    <Space wrap size={[4, 4]}>
                      {a.approvers.map((id) => (
                        <Tag
                          key={id}
                          color={
                            a.approved.includes(id)
                              ? 'success'
                              : a.rejected.some((r) => r.approverId === id)
                                ? 'error'
                                : 'default'
                          }
                        >
                          {nameOf(id)}：
                          {a.approved.includes(id)
                            ? '已通过'
                            : a.rejected.find((r) => r.approverId === id)?.decision === 'reject'
                              ? '已打回'
                              : a.rejected.find((r) => r.approverId === id)?.decision ===
                                  'request-changes'
                                ? '要求修改'
                                : '待审批'}
                        </Tag>
                      ))}
                    </Space>
                    {canAct && (
                      <>
                        <Input.TextArea
                          rows={2}
                          placeholder="审批意见（可选）"
                          value={approvalComment}
                          onChange={(e) => setApprovalComment(e.target.value)}
                        />
                        <Space>
                          <Button type="primary" onClick={() => void handleApprove(a.stageId, 'approve')}>
                            通过
                          </Button>
                          <Button danger onClick={() => void handleApprove(a.stageId, 'request-changes')}>
                            打回
                          </Button>
                        </Space>
                      </>
                    )}
                  </Space>
                </Card>
              );
            })}
          </Space>
        )}
      </Drawer>

      <Drawer
        title={detailReq?.title ?? '需求详情'}
        open={!!detailReq}
        onClose={() => setDetailReq(undefined)}
        width={1200}
        destroyOnClose
      >
        {detailReq && (
          <Tabs
            items={[
              {
                key: 'dashboard',
                label: '看板',
                children: (
                  <Dashboard
                    projectId={detailReq.projectId}
                    lifecycle={detailReq.lifecycle}
                    requirementId={detailReq.id}
                  />
                ),
              },
              {
                key: 'assignment',
                label: '人员分工',
                children: (
                  <ReassignTab
                    requirementId={detailReq.id}
                    currentUser={currentUser}
                    teamMembers={teamMembers}
                    users={users}
                    onReassigned={handleReassigned}
                  />
                ),
              },
              {
                key: 'stage-docs',
                label: '阶段文档',
                children: <StageDocuments requirementId={detailReq.id} />,
              },
              {
                key: 'artifacts',
                label: '产物',
                children: <RequirementArtifacts projectId={detailReq.projectId} />,
              },
              {
                key: 'validation',
                label: '校验历史',
                children: <ValidationHistory projectId={detailReq.projectId} />,
              },
              {
                key: 'stage-review',
                label: '阶段评审',
                children: <Approvals projectId={detailReq.projectId} />,
              },
              {
                key: 'approval-tickets',
                label: '资产入库审批',
                children: <ApprovalTickets requirementId={detailReq.id} />,
              },
            ]}
          />
        )}
      </Drawer>
    </Card>
  );
}
