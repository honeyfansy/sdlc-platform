import { useCallback, useEffect, useState } from 'react';
import { App, Button, Card, Descriptions, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { history } from '@umijs/max';
import { getDiagnostics, getAudit, type AuditRecord, type DiagnosticsResponse } from '@/services/observability';
import { getRequirements, getUsers } from '@/services/org';
import { stageLabel } from '@/utils/stages';
import { fmtLocalTimeShort } from '@/utils/time';
import { userLabel } from '@/utils/users';

/** 审计动作 → 中文（AuditAction 全集已核实；查不到原样显示）。 */
const ACTION_LABELS: Record<string, string> = {
  'workflow-start': '启动流程',
  'stage-done': '阶段完成',
  'stage-blocked': '阶段拦截',
  approve: '通过',
  reject: '拒绝',
  'request-changes': '要求修改',
  'retry-stage': '重试阶段',
  rollback: '回滚',
  pause: '暂停',
  resume: '恢复',
  'stage-transition': '阶段流转',
};

/** 审计决策 → 中文（仅决策类审计携带；空/其它原样或 -）。 */
const DECISION_LABELS: Record<string, string> = {
  approve: '通过',
  reject: '拒绝',
  'request-changes': '要求修改',
};

/**
 * 观测 / 日志排查页：观测诊断（事件数/校验问题/落盘失败/上报结果）+ 最近审计记录。
 */
export default function Observability() {
  const { message } = App.useApp();
  const [data, setData] = useState<DiagnosticsResponse>();
  const [loading, setLoading] = useState(false);
  /** 决策审查人 id → 用户名（getUsers 转码；失败静默降级为原样 id） */
  const [userNameMap, setUserNameMap] = useState<Record<string, string>>({});
  /** projectId → 需求标题（getRequirements 转码；失败静默降级为原样 projectId） */
  const [projectTitleMap, setProjectTitleMap] = useState<Record<string, string>>({});
  /** projectId → 需求 ID（用于「项目」列跳转到需求详情抽屉） */
  const [projectReqMap, setProjectReqMap] = useState<Record<string, string>>({});
  const [auditItems, setAuditItems] = useState<AuditRecord[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditPage, setAuditPage] = useState(1);
  const [auditPageSize, setAuditPageSize] = useState(20);
  const [auditLoading, setAuditLoading] = useState(false);

  const loadAudit = useCallback(async (page: number, pageSize: number) => {
    setAuditLoading(true);
    try {
      const res = await getAudit(page, pageSize);
      setAuditItems(res.items);
      setAuditTotal(res.total);
      setAuditPage(res.page);
      setAuditPageSize(res.pageSize);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAuditLoading(false);
    }
  }, [message]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await getDiagnostics());
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadAudit(1, 20);
  }, [loadAudit]);

  /** 审计转码所需参照数据：并发拉取用户 + 需求，失败静默降级（表内查不到时原样显示）。 */
  useEffect(() => {
    void Promise.all([
      getUsers().catch(() => []),
      getRequirements().catch(() => []),
    ]).then(([users, requirements]) => {
      const userMap: Record<string, string> = {};
      for (const u of users) userMap[u.id] = userLabel(u, users);
      setUserNameMap(userMap);

      const projectMap: Record<string, string> = {};
      const projectReqMap: Record<string, string> = {};
      for (const r of requirements) {
        projectMap[r.projectId] = r.title;
        projectReqMap[r.projectId] = r.id;
      }
      setProjectTitleMap(projectMap);
      setProjectReqMap(projectReqMap);
    });
  }, []);

  const actorLabel = (actor?: string) => {
    if (!actor) return '-';
    if (actor === 'system') return '系统';
    if (actor === 'human') return '人工';
    return userNameMap[actor] ?? actor;
  };

  const auditColumns: ColumnsType<AuditRecord> = [
    { title: '时间', dataIndex: 'timestamp', width: 190, render: (v: string) => fmtLocalTimeShort(v) },
    {
      title: '动作',
      dataIndex: 'action',
      width: 120,
      render: (v?: string) => (v ? ACTION_LABELS[v] ?? v : '-'),
    },
    { title: '操作人', dataIndex: 'actor', width: 120, render: (v?: string) => actorLabel(v) },
    {
      title: '项目',
      dataIndex: 'projectId',
      width: 220,
      render: (pid?: string) => {
        if (!pid) return '-';
        const label = projectTitleMap[pid] ?? pid;
        const reqId = projectReqMap[pid];
        const inner = reqId ? (
          <Typography.Link
            onClick={() =>
              history.push(`/requirements?openDetail=${encodeURIComponent(reqId)}`)
            }
          >
            {label}
          </Typography.Link>
        ) : (
          <Typography.Text>{label}</Typography.Text>
        );
        return (
          <Tooltip title={label} placement="topLeft">
            <Typography.Text
              ellipsis
              style={{ display: 'inline-block', maxWidth: 200, verticalAlign: 'middle' }}
            >
              {inner}
            </Typography.Text>
          </Tooltip>
        );
      },
    },
    {
      title: '阶段',
      dataIndex: 'stageId',
      width: 100,
      render: (v?: string) => (v ? stageLabel(v) : '-'),
    },
    {
      title: '决策',
      dataIndex: 'decision',
      width: 100,
      render: (v?: string) => (v ? DECISION_LABELS[v] ?? v : '-'),
    },
    { title: '原因', dataIndex: 'reason', ellipsis: true },
  ];

  const diag = data?.diagnostics;
  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="观测诊断"
        extra={
          <Button size="small" loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        }
      >
        <Descriptions size="small" column={4}>
          <Descriptions.Item label="事件总数">{diag?.totalEvents ?? '-'}</Descriptions.Item>
          <Descriptions.Item label="校验问题">{diag?.validationIssues?.length ?? 0}</Descriptions.Item>
          <Descriptions.Item label="落盘失败">{diag?.persistenceFailures?.length ?? 0}</Descriptions.Item>
          <Descriptions.Item label="上报结果数">{diag?.exporterResults?.length ?? 0}</Descriptions.Item>
        </Descriptions>
        {diag && diag.validationIssues.length > 0 && (
          <Typography.Paragraph type="danger" style={{ marginTop: 8 }}>
            校验问题：{diag.validationIssues.map((i) => `${i.spanId}: ${i.message}`).join('；')}
          </Typography.Paragraph>
        )}
        {diag && diag.persistenceFailures.length > 0 && (
          <Typography.Paragraph type="danger" style={{ marginTop: 8 }}>
            落盘失败：{diag.persistenceFailures.map((i) => `${i.spanId}: ${i.message}`).join('；')}
          </Typography.Paragraph>
        )}
      </Card>

      <Card title="最近审计记录">
        <Space wrap size={[4, 4]} style={{ marginBottom: 8 }}>
          <Tag color="blue">append-only 审计</Tag>
          <Typography.Text type="secondary">按时间倒序，分页查看</Typography.Text>
        </Space>
        <Table
          rowKey={(r, i) => (r.requestId as string) ?? String(i)}
          size="small"
          columns={auditColumns}
          dataSource={auditItems}
          loading={auditLoading}
          pagination={{
            current: auditPage,
            pageSize: auditPageSize,
            total: auditTotal,
            showSizeChanger: true,
            showTotal: (t) => `共 ${t} 条`,
            onChange: (page, pageSize) => void loadAudit(page, pageSize),
          }}
        />
      </Card>
    </Space>
  );
}
