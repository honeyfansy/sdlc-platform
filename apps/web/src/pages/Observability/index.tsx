import { useCallback, useEffect, useState } from 'react';
import { App, Button, Card, Descriptions, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { getDiagnostics, type AuditRecord, type DiagnosticsResponse } from '@/services/observability';

/**
 * 观测 / 日志排查页：观测诊断（事件数/校验问题/落盘失败/上报结果）+ 最近审计记录。
 */
export default function Observability() {
  const { message } = App.useApp();
  const [data, setData] = useState<DiagnosticsResponse>();
  const [loading, setLoading] = useState(false);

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

  const auditColumns: ColumnsType<AuditRecord> = [
    { title: '时间', dataIndex: 'timestamp', width: 190 },
    { title: '动作', dataIndex: 'action', width: 120 },
    { title: 'actor', dataIndex: 'actor', width: 120 },
    { title: '项目', dataIndex: 'projectId', width: 140, ellipsis: true },
    { title: '阶段', dataIndex: 'stageId', width: 100 },
    { title: 'decision', dataIndex: 'decision', width: 100 },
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
          <Typography.Text type="secondary">最近 100 条（倒序）</Typography.Text>
        </Space>
        <Table
          rowKey={(r, i) => (r.requestId as string) ?? String(i)}
          size="small"
          columns={auditColumns}
          dataSource={data?.recentAudit ?? []}
          loading={loading}
          pagination={false}
        />
      </Card>
    </Space>
  );
}
