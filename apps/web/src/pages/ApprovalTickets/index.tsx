import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Radio,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { history } from '@umijs/max';
import {
  createApprovalTicket,
  decideApprovalTicket,
  listApprovalTicketsPage,
  type ApprovalTicket,
  type ApprovalTicketListQuery,
  type ApprovalTicketStatus,
} from '@/services/approval';
import { fmtLocalTime } from '@/utils/time';
import { loadSavedReviewer, saveReviewer } from '@/utils/storage';

interface ApprovalTicketsProps {
  /**
   * 嵌入模式：锁定某个需求（来自「需求详情」抽屉 Tab）。
   * 传入后列表始终按该需求过滤，创建弹窗不再手输需求 ID；
   * 不传则保持独立页面行为（列表全量 + 创建可自由选择需求）。
   */
  requirementId?: string;
}

/**
 * G-15 资产入库审批单（WBS 7.2/5.6）：待批队列 + 异步审批 + 审计记录。
 *
 * 资产（需求/设计/测试用例/测试报告等）写入知识库前创建审批单 → 待批队列；
 * 审批异步进行，任一审批人裁决即定案（approve → 通过 / reject → 驳回），终态不可再裁决。
 * MVP：列表（Tab 按状态过滤）+ 创建表单 + 裁决按钮；RACI 审批角色写入（按项目/阶段自动
 * 推导审批人）与审批单 → 知识库联动（裁决后自动放行入库）留集成阶段。
 *
 * 可独立使用（路由页）也可嵌入（需求详情抽屉 Tab，传入 requirementId 锁定需求）。
 */
export default function ApprovalTickets({
  requirementId: lockedRequirementId,
}: ApprovalTicketsProps) {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const [tickets, setTickets] = useState<ApprovalTicket[]>([]);
  const [ticketTotal, setTicketTotal] = useState(0);
  const [ticketPage, setTicketPage] = useState(1);
  const [ticketPageSize, setTicketPageSize] = useState(10);
  const [statusTab, setStatusTab] = useState<ApprovalTicketStatus | 'all'>('pending');
  const [createOpen, setCreateOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [createForm] = Form.useForm();

  /** 裁决中的审批单（null = 未打开裁决弹窗）。 */
  const [deciding, setDeciding] = useState<ApprovalTicket | null>(null);
  const [decideForm] = Form.useForm();

  const load = useCallback(
    async (status: ApprovalTicketStatus | 'all', page = 1, pageSize = 10) => {
      setLoading(true);
      try {
        // 嵌入模式（锁定需求）下始终带 requirementId 过滤；独立模式保持全量。
        const query: ApprovalTicketListQuery = {};
        if (lockedRequirementId !== undefined) query.requirementId = lockedRequirementId;
        if (status !== 'all') query.status = status;
        const res = await listApprovalTicketsPage(page, pageSize, Object.keys(query).length > 0 ? query : undefined);
        setTickets(res.items);
        setTicketTotal(res.total);
        setTicketPage(res.page);
        setTicketPageSize(res.pageSize);
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [message, lockedRequirementId],
  );

  useEffect(() => {
    void load(statusTab, 1, 10);
  }, [load, statusTab]);

  const importanceTag = (level: ApprovalTicket['risk']) =>
    level === 'critical' ? <Tag color="red">关键</Tag> : <Tag color="orange">高</Tag>;

  const statusTag = (status: ApprovalTicketStatus) =>
    status === 'pending' ? (
      <Tag color="gold">待批</Tag>
    ) : status === 'approved' ? (
      <Tag color="success">已通过</Tag>
    ) : (
      <Tag color="error">已驳回</Tag>
    );

  const columns: ColumnsType<ApprovalTicket> = [
    { title: '审批单', dataIndex: 'id', key: 'id', ellipsis: true, width: 200 },
    // 嵌入模式（锁定需求）下列表已按需求过滤，「需求」列冗余，省略。
    ...(lockedRequirementId === undefined
      ? [
          {
            title: '需求',
            dataIndex: 'requirementId',
            key: 'requirementId',
            ellipsis: true,
            width: 140,
            render: (rid?: string) =>
              rid ? (
                <Typography.Link
                  onClick={() =>
                    history.push(`/requirements?openDetail=${encodeURIComponent(rid)}`)
                  }
                >
                  {rid}
                </Typography.Link>
              ) : (
                '-'
              ),
          },
        ]
      : []),
    { title: '操作', dataIndex: 'operation', key: 'operation', width: 180 },
    { title: '重要性', dataIndex: 'risk', key: 'risk', width: 90, render: importanceTag },
    { title: '状态', dataIndex: 'status', key: 'status', width: 90, render: statusTag },
    { title: '发起人', dataIndex: 'requesterId', key: 'requesterId', width: 130, ellipsis: true },
    {
      title: '审批人',
      dataIndex: 'approverIds',
      key: 'approverIds',
      width: 180,
      render: (ids: string[]) =>
        Array.isArray(ids) && ids.length > 0
          ? ids.map((id) => <Tag key={id}>{id}</Tag>)
          : '-',
    },
    {
      title: '裁决',
      key: 'decision',
      width: 90,
      render: (_: unknown, ticket: ApprovalTicket) =>
        ticket.decision ? (
          <Tag color={ticket.decision === 'approve' ? 'green' : 'red'}>
            {ticket.decision === 'approve' ? '通过' : '驳回'}
          </Tag>
        ) : (
          '-'
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 160,
      render: (_: unknown, ticket: ApprovalTicket) =>
        ticket.status === 'pending' ? (
          <Space>
            <Button
              type="link"
              size="small"
              onClick={() => openDecide(ticket, 'approve')}
            >
              通过
            </Button>
            <Button type="link" size="small" danger onClick={() => openDecide(ticket, 'reject')}>
              驳回
            </Button>
          </Space>
        ) : (
          '-'
        ),
    },
    { title: '创建时间', dataIndex: 'createdAt', key: 'createdAt', width: 190, render: (v: string) => fmtLocalTime(v) },
    { title: '裁决时间', dataIndex: 'decidedAt', key: 'decidedAt', width: 190, render: (v?: string) => v ?? '-' },
  ];

  const closeCreate = () => {
    setCreateOpen(false);
    createForm.resetFields();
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
      const approverIds =
        typeof values.approverIds === 'string' && values.approverIds.trim() !== ''
          ? values.approverIds
              .split(/[,，\s]+/)
              .map((s: string) => s.trim())
              .filter(Boolean)
          : [];
      if (approverIds.length === 0) {
        message.error('approverIds 至少一个审批人');
        return;
      }
      // 嵌入模式（锁定需求）下 requirementId 固定用 lockedRequirementId，不再取表单值。
      const requirementId = lockedRequirementId ?? String(values.requirementId);
      await createApprovalTicket({
        requirementId,
        operation: String(values.operation),
        risk: values.risk === 'critical' ? 'critical' : 'high',
        description: String(values.description),
        requesterId: String(values.requesterId),
        approverIds,
      });
      message.success('审批单已创建，进入待批队列');
      closeCreate();
      setStatusTab('pending');
      await load('pending');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const openDecide = (ticket: ApprovalTicket, decision: 'approve' | 'reject') => {
    setDeciding(ticket);
    decideForm.setFieldsValue({
      decision,
      approverId: loadSavedReviewer(),
      comment: '',
    });
  };

  const closeDecide = () => {
    setDeciding(null);
    decideForm.resetFields();
  };

  const handleDecide = async () => {
    if (deciding === null) return;
    let values: { approverId: string; decision: 'approve' | 'reject'; comment?: string };
    try {
      values = (await decideForm.validateFields()) as {
        approverId: string;
        decision: 'approve' | 'reject';
        comment?: string;
      };
    } catch {
      return;
    }
    saveReviewer(values.approverId);
    setSubmitting(true);
    try {
      const decided = await decideApprovalTicket(deciding.id, values);
      message.success(decided.status === 'approved' ? '已通过该审批单' : '已驳回该审批单');
      closeDecide();
      await load(statusTab);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="资产入库审批"
        extra={
          <Space>
            <Button onClick={() => void load(statusTab)} loading={loading}>
              刷新
            </Button>
            <Button type="primary" onClick={() => setCreateOpen(true)}>
              创建审批单
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="G-15：资产入库需审批（WBS 7.2/5.6）"
          description={
            <>
              资产（需求/设计/测试用例/测试报告等）写入知识库前创建审批单进入待批队列，审批
              <b>异步</b>进行、不阻塞流程；任一审批人裁决即定案（approve → 通过 / reject →
              驳回），终态不可再裁决。整单即审计记录：发起人 / 审批人（RACI 的 A 角色）/
              裁决结果 / 裁决时间留痕。审批单 → 知识库联动（裁决后自动放行入库）
              与 RACI 审批角色自动推导留集成阶段。
              {lockedRequirementId !== undefined && (
                <>
                  <br />
                  当前锁定需求：<Typography.Text code>{lockedRequirementId}</Typography.Text>（列表与创建均限定该需求）。
                </>
              )}
            </>
          }
        />
        <Tabs
          activeKey={statusTab}
          onChange={(key) => setStatusTab(key as ApprovalTicketStatus | 'all')}
          items={[
            { key: 'pending', label: '待批队列' },
            { key: 'approved', label: '已通过' },
            { key: 'rejected', label: '已驳回' },
            { key: 'all', label: '全部' },
          ]}
        />
        <Table<ApprovalTicket>
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={tickets}
          pagination={{
            current: ticketPage,
            pageSize: ticketPageSize,
            total: ticketTotal,
            showSizeChanger: true,
            showTotal: (t) => `共 ${t} 条`,
            onChange: (page, pageSize) => void load(statusTab, page, pageSize),
          }}
          locale={{ emptyText: '暂无审批单，点击「创建审批单」发起资产入库审批' }}
        />
      </Card>

      <Modal
        title="创建资产入库审批单"
        open={createOpen}
        onOk={() => void handleCreate()}
        confirmLoading={submitting}
        onCancel={closeCreate}
        width={560}
      >
        <Form
          form={createForm}
          layout="vertical"
          // 嵌入模式（锁定需求）下需求 ID 固定为 lockedRequirementId（只读展示）。
          initialValues={{ requirementId: lockedRequirementId }}
        >
          <Form.Item
            name="requirementId"
            label={lockedRequirementId !== undefined ? '需求 ID（当前锁定需求）' : '需求 ID'}
            rules={[{ required: true, message: '必填' }]}
          >
            {lockedRequirementId !== undefined ? (
              <Input disabled />
            ) : (
              <Input placeholder="如 req-xxx / 项目 ID" />
            )}
          </Form.Item>
          <Form.Item
            name="operation"
            label="入库资产"
            rules={[{ required: true, message: '必填' }]}
          >
            <Input placeholder="如 需求文档 / 架构设计 / 测试用例 / 测试报告" />
          </Form.Item>
          <Form.Item name="risk" label="资产重要性" rules={[{ required: true, message: '必填' }]}>
            <Select
              placeholder="选择资产重要性"
              options={[
                { value: 'high', label: '高' },
                { value: 'critical', label: '关键' },
              ]}
            />
          </Form.Item>
          <Form.Item
            name="description"
            label="操作说明"
            rules={[{ required: true, message: '必填' }]}
          >
            <Input.TextArea rows={3} placeholder="入库资产内容与说明" />
          </Form.Item>
          <Form.Item
            name="requesterId"
            label="发起人 ID"
            rules={[{ required: true, message: '必填' }]}
          >
            <Input placeholder="发起入库的工程师用户 ID" />
          </Form.Item>
          <Form.Item
            name="approverIds"
            label="审批人 ID（逗号分隔，可多人）"
            rules={[{ required: true, message: '必填' }]}
          >
            <Input placeholder="如 u-approver-1, u-approver-2" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`裁决审批单：${deciding?.id ?? ''}`}
        open={deciding !== null}
        onOk={() => void handleDecide()}
        confirmLoading={submitting}
        onCancel={closeDecide}
        width={480}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message={`操作：${deciding?.operation ?? ''}（${deciding?.risk === 'critical' ? '关键' : '高'}）`}
          description={deciding?.description}
        />
        <Form form={decideForm} layout="vertical">
          <Form.Item
            name="approverId"
            label="审批人 ID"
            rules={[{ required: true, message: '必填' }]}
          >
            <Input placeholder="你的用户 ID（RACI 的 A 角色）" />
          </Form.Item>
          <Form.Item name="decision" label="裁决" rules={[{ required: true, message: '必填' }]}>
            <Radio.Group>
              <Radio value="approve">通过（approve）</Radio>
              <Radio value="reject">驳回（reject）</Radio>
            </Radio.Group>
          </Form.Item>
          <Form.Item name="comment" label="裁决意见（驳回时建议填写原因）">
            <Input.TextArea rows={3} placeholder="可选" />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
