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
  TreeSelect,
  Typography,
} from 'antd';
import { history } from '@umijs/max';
import type { ColumnsType } from 'antd/es/table';
import {
  createRequirement,
  getApprovals,
  getRequirements,
  getTeamMembers,
  getTeams,
  getTemplates,
  startRequirement,
  submitApproval,
  type Requirement,
  type RequirementTemplate,
  type StageApprovalStatus,
  type StageAssignmentInput,
  type Team,
  type TeamMember,
} from '@/services/org';
import { loadCurrentUser } from '@/utils/auth';
import { STAGE_IDS, stageLabel } from '@/utils/stages';
import StageDocuments from '@/pages/StageDocuments';
import ValidationHistory from '@/pages/ValidationHistory';

const LIFECYCLE_META: Record<string, { label: string; color: string }> = {
  draft: { label: '新建', color: 'default' },
  active: { label: '进行中', color: 'processing' },
  done: { label: '已完成', color: 'success' },
  archived: { label: '已归档', color: 'default' },
  cancelled: { label: '已取消', color: 'error' },
};

function stagesFromTemplate(template?: RequirementTemplate): StageAssignmentInput[] {
  const stages = template?.stages ?? STAGE_IDS.map((stageId) => ({ stageId }));
  return stages.map((s) => ({
    stageId: s.stageId,
    ownerIds: [],
    approverIds: [],
    reviewRequired: 'reviewRequired' in s ? s.reviewRequired : false,
  }));
}

/** 团队挂载模板解析（客户端版，与 @dlc/org resolveTeamTemplate 同序：二级 > 一级 > 默认）。 */
function resolveTeamTemplateRef(team: Team | undefined, teams: Team[]): { templateRefId: string; templateRefVersion: string } {
  const parent = team?.parentId ? teams.find((t) => t.id === team.parentId) : undefined;
  if (team?.templateRefId) {
    return { templateRefId: team.templateRefId, templateRefVersion: team.templateRefVersion ?? 'v1.0.0' };
  }
  if (parent?.templateRefId) {
    return { templateRefId: parent.templateRefId, templateRefVersion: parent.templateRefVersion ?? 'v1.0.0' };
  }
  return { templateRefId: 'dlc/default-flow', templateRefVersion: 'v1.0.0' };
}

/** 需求列表：创建需求（选模板带出阶段、给每阶段选多人负责人/审批人）、启动、看进度。 */
export default function Requirements() {
  const { message } = App.useApp();
  const currentUser = useMemo(() => loadCurrentUser(), []);
  const [teams, setTeams] = useState<Team[]>([]);
  const [teamId, setTeamId] = useState<string>();
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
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

  useEffect(() => {
    getTeams()
      .then((t) => {
        setTeams(t);
        if (t.length && !teamId) setTeamId(t[0].id);
      })
      .catch(() => message.error('加载团队失败'));
    getTemplates()
      .then(setTemplates)
      .catch(() => setTemplates([]));
  }, []);

  const loadRequirements = useCallback(
    async (tid?: string) => {
      setLoading(true);
      try {
        setRequirements(await getRequirements(tid));
      } catch {
        setRequirements([]);
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const loadMembers = useCallback(async (tid: string) => {
    try {
      setMembers(await getTeamMembers(tid));
    } catch {
      setMembers([]);
    }
  }, []);

  useEffect(() => {
    if (teamId) {
      void loadRequirements(teamId);
      void loadMembers(teamId);
    }
  }, [teamId, loadRequirements, loadMembers]);

  const memberOptions = useMemo(
    () => members.map((m) => ({ label: m.user?.name ?? m.userId, value: m.userId })),
    [members],
  );

  /** 团队树形选择数据：一级团队 → 二级小团队（可只选一级、也可选二级）。 */
  const teamTreeData = useMemo(() => {
    const childrenByParent = new Map<string, Team[]>();
    const roots: Team[] = [];
    for (const t of teams) {
      if (t.parentId) {
        const arr = childrenByParent.get(t.parentId) ?? [];
        arr.push(t);
        childrenByParent.set(t.parentId, arr);
      } else {
        roots.push(t);
      }
    }
    return roots.map((r) => ({
      value: r.id,
      title: `${r.name}（${r.code}）`,
      children: (childrenByParent.get(r.id) ?? []).map((c) => ({
        value: c.id,
        title: `${c.name}（${c.code}）`,
      })),
    }));
  }, [teams]);

  /** 按团队挂载链预填模板：选团队 → 带出该团队生效的模板（二级 > 一级 > 默认）。 */
  const applyTeamTemplate = (tid: string) => {
    const team = teams.find((t) => t.id === tid);
    const ref = resolveTeamTemplateRef(team, teams);
    const tpl = templates.find((t) => `dlc/${t.code}` === ref.templateRefId);
    form.setFieldValue('templateId', tpl?.id);
    setStageAssignments(stagesFromTemplate(tpl));
  };

  const handleOpenCreate = () => {
    form.resetFields();
    form.setFieldValue('teamId', teamId);
    form.setFieldValue('ownerId', currentUser?.id);
    // 按当前筛选团队带出其生效模板（二级 > 一级 > 默认）
    if (teamId) {
      applyTeamTemplate(teamId);
    } else {
      const tpl = templates[0];
      form.setFieldValue('templateId', tpl?.id);
      setStageAssignments(stagesFromTemplate(tpl));
    }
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
      await createRequirement({ ...values, stageAssignments: validAssignments });
      message.success('需求已创建');
      setCreateOpen(false);
      void loadRequirements(teamId);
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
      history.push(`/dashboard?projectId=${encodeURIComponent(req.projectId)}`);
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
      void loadRequirements(teamId);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const columns: ColumnsType<Requirement> = [
    { title: '标题', dataIndex: 'title', ellipsis: true },
    {
      title: '团队',
      dataIndex: 'teamId',
      width: 120,
      render: (id: string) => teams.find((t) => t.id === id)?.name ?? id,
    },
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
          <Button size="small" type="primary" onClick={() => void handleStart(req)}>
            启动
          </Button>
          <Button
            size="small"
            onClick={() => history.push(`/dashboard?projectId=${encodeURIComponent(req.projectId)}`)}
          >
            看板
          </Button>
          <Button size="small" onClick={() => setDetailReq(req)}>
            详情
          </Button>
          {req.lifecycle === 'active' && req.currentStage && (
            <Button size="small" onClick={() => void openApprovals(req)}>
              审批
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
          options={memberOptions}
          value={row.approverIds}
          onChange={(v) =>
            setStageAssignments((prev) => prev.map((s, i) => (i === index ? { ...s, approverIds: v } : s)))
          }
        />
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
          <Select
            style={{ width: 160 }}
            placeholder="团队"
            options={teams.map((t) => ({ label: t.name, value: t.id }))}
            value={teamId}
            onChange={(v) => setTeamId(v)}
          />
          <Button type="primary" onClick={handleOpenCreate}>
            创建需求
          </Button>
        </Space>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        当前用户：{currentUser?.name ?? '未登录'}（{currentUser ? '本地账号' : '请先登录'}）
      </Typography.Paragraph>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={requirements}
        loading={loading}
        pagination={false}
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
            <Form.Item name="teamId" label="所属团队" rules={[{ required: true }]}>
              <TreeSelect
                style={{ width: 240 }}
                treeData={teamTreeData}
                placeholder="选团队（一级/二级）"
                treeDefaultExpandAll
                onChange={(v) => {
                  if (v) {
                    void loadMembers(v);
                    applyTeamTemplate(v);
                  }
                }}
              />
            </Form.Item>
            <Form.Item name="ownerId" label="需求负责人" rules={[{ required: true }]}>
              <Select style={{ width: 200 }} options={memberOptions} placeholder="选负责人" />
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
        title={approvalReq ? `审批 — ${approvalReq.title}` : '审批'}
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
              const nameOf = (id: string) =>
                members.find((m) => m.userId === id)?.user?.name ?? id;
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
        width={1080}
        destroyOnClose
      >
        {detailReq && (
          <Tabs
            items={[
              {
                key: 'stage-docs',
                label: '阶段文档',
                children: <StageDocuments requirementId={detailReq.id} />,
              },
              {
                key: 'validation',
                label: '校验历史',
                children: <ValidationHistory projectId={detailReq.projectId} />,
              },
            ]}
          />
        )}
      </Drawer>
    </Card>
  );
}
