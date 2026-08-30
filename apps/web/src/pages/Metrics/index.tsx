import { useCallback, useEffect, useState } from 'react';
import {
  App,
  Button,
  Card,
  Col,
  Empty,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  getBhsSeries,
  getFailureModes,
  getGateCounts,
  getMetricsSummary,
  type BhsSeries,
  type BhsSeriesPoint,
  type FailureModeAggregate,
  type GateCounts,
  type MetricsDiagnostics,
} from '@/services/metrics';

/**
 * G-06 度量看板 v1（WBS 4.6）：双周趋势（BHS 序列）/ 门禁元指标 / 失败模式 Top-N。
 *
 * 数据源 = @dlc/api /api/v1/metrics/* 只读聚合端点（observability 缓冲 + 已落盘事件）。
 * v1 为单轨度量（全量事件流）；三轨度量（AI 产出质量 / 前后对比 / 团队对比）与
 * 对照组数据在集成阶段接入（TraceEvent 补 projectId 后可按项目/团队过滤）。
 */
export default function Metrics() {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const [diagnostics, setDiagnostics] = useState<MetricsDiagnostics>();
  const [bhs, setBhs] = useState<BhsSeries>({ points: [], average: 0, count: 0 });
  const [gates, setGates] = useState<GateCounts>();
  const [failureModes, setFailureModes] = useState<FailureModeAggregate[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // 调 4 个度量端点（summary 提供诊断计数；bhs/gates/failure-modes 各供一个面板）
      const [summary, bhsSeries, gateCounts, modes] = await Promise.all([
        getMetricsSummary(),
        getBhsSeries(),
        getGateCounts(),
        getFailureModes(10),
      ]);
      setDiagnostics(summary.diagnostics);
      setBhs(bhsSeries);
      setGates(gateCounts);
      setFailureModes(modes);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="度量看板 v1"
        extra={
          <Button size="small" loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        }
      >
        <Space wrap size={[24, 12]}>
          <Tag color="blue">G-06 度量看板 v1</Tag>
          <Typography.Text type="secondary">
            单轨度量（全量事件流）；三轨度量与对照组数据后续接入
          </Typography.Text>
        </Space>
      </Card>

      <Row gutter={[12, 12]}>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="事件总数" value={diagnostics?.totalEvents ?? '-'} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="平均 BHS"
              value={bhs.average}
              precision={1}
              suffix="/ 100"
              valueStyle={{ color: bhsColor(bhs.average) }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="BHS trace 数" value={bhs.count} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="门禁事件总数" value={gates?.total ?? 0} />
          </Card>
        </Col>
      </Row>

      <Card
        title="BHS 双周趋势"
        extra={
          <Space size={4}>
            <Tag color={bhsColor(bhs.average)}>平均 {bhs.average.toFixed(1)}</Tag>
            <Typography.Text type="secondary">按 trace 最近事件时间排序</Typography.Text>
          </Space>
        }
      >
        <BhsTrendChart points={bhs.points} />
        <Table<BhsSeriesPoint>
          style={{ marginTop: 16 }}
          rowKey={(r) => r.traceId}
          size="small"
          columns={bhsColumns}
          dataSource={bhs.points}
          pagination={false}
          scroll={{ x: 640 }}
        />
      </Card>

      <Card title="门禁元指标">
        <Row gutter={[12, 12]}>
          <Col xs={12} md={4}>
            <Card size="small">
              <Statistic title="自动门禁 · 通过" value={gates?.gatePassed ?? 0} valueStyle={{ color: '#52c41a' }} />
            </Card>
          </Col>
          <Col xs={12} md={4}>
            <Card size="small">
              <Statistic title="自动门禁 · 拦截" value={gates?.gateBlocked ?? 0} valueStyle={{ color: '#ff4d4f' }} />
            </Card>
          </Col>
          <Col xs={12} md={4}>
            <Card size="small">
              <Statistic title="自动门禁 · 标记" value={gates?.gateFlagged ?? 0} valueStyle={{ color: '#faad14' }} />
            </Card>
          </Col>
          <Col xs={12} md={4}>
            <Card size="small">
              <Statistic title="人工门禁 · 放行" value={gates?.humanApproved ?? 0} valueStyle={{ color: '#52c41a' }} />
            </Card>
          </Col>
          <Col xs={12} md={4}>
            <Card size="small">
              <Statistic title="人工门禁 · 挂起/打回" value={gates?.humanBlocked ?? 0} valueStyle={{ color: '#fa8c16' }} />
            </Card>
          </Col>
        </Row>
      </Card>

      <Card
        title="失败模式 Top-N"
        extra={<Tag color="orange">按 seen 降序（4.4 双周汇总口径）</Tag>}
      >
        <Table<FailureModeAggregate>
          rowKey={(r) => r.code}
          size="small"
          columns={failureColumns}
          dataSource={failureModes}
          loading={loading}
          pagination={false}
          locale={{ emptyText: <Empty description="暂无失败模式（全量通过）" /> }}
        />
      </Card>
    </Space>
  );
}

/** BHS 分数 → 语义色（≥80 绿 / ≥60 橙 / <60 红）。 */
function bhsColor(score: number): string {
  if (score >= 80) return '#52c41a';
  if (score >= 60) return '#fa8c16';
  return '#ff4d4f';
}

/** BHS 序列表列（下钻：五类扣分输入）。 */
const bhsColumns: ColumnsType<BhsSeriesPoint> = [
  { title: 'traceId', dataIndex: 'traceId', ellipsis: true },
  {
    title: 'BHS',
    dataIndex: 'score',
    width: 90,
    render: (score: number) => <Tag color={bhsColor(score)}>{score.toFixed(0)}</Tag>,
  },
  { title: 'Rf 语义回退', dataIndex: ['inputs', 'rf'], width: 100 },
  { title: 'Rb 实现回退', dataIndex: ['inputs', 'rb'], width: 100 },
  { title: 'Rh 幻觉回退', dataIndex: ['inputs', 'rh'], width: 100 },
  { title: 'S 冗余步数', dataIndex: ['inputs', 's'], width: 90 },
  { title: 'T token 异常', dataIndex: ['inputs', 't'], width: 90 },
  { title: '最近事件时间', dataIndex: 'timestamp', width: 190 },
];

/** 失败模式 Top-N 列。 */
const failureColumns: ColumnsType<FailureModeAggregate> = [
  {
    title: 'code',
    dataIndex: 'code',
    width: 220,
    render: (code: string) => <Typography.Text code>{code}</Typography.Text>,
  },
  { title: '命中次数', dataIndex: 'seen', width: 100 },
  { title: '最近命中', dataIndex: 'lastSeen', width: 190 },
  { title: '样例原因', dataIndex: 'reason', ellipsis: true },
];

/**
 * BHS 趋势折线图（纯 SVG，无第三方图表依赖）。
 * x 轴 = trace 时间序，y 轴 = BHS 0-100；虚线 = 平均线。
 */
function BhsTrendChart({ points }: { points: BhsSeriesPoint[] }) {
  const width = 760;
  const height = 240;
  const pad = { top: 20, right: 20, bottom: 28, left: 44 };

  if (points.length === 0) {
    return <Empty description="暂无 BHS 数据（请先跑通一次项目流程产生观测事件）" />;
  }

  const n = points.length;
  const x = (i: number): number =>
    pad.left + (i / Math.max(1, n - 1)) * (width - pad.left - pad.right);
  const y = (score: number): number =>
    pad.top + (1 - clamp(score, 0, 100) / 100) * (height - pad.top - pad.bottom);

  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`)
    .join(' ');

  const average = points.reduce((acc, p) => acc + p.score, 0) / n;

  return (
    <svg width="100%" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="BHS 双周趋势">
      {/* 网格 + y 轴刻度 */}
      {[0, 25, 50, 75, 100].map((v) => (
        <g key={v}>
          <line
            x1={pad.left}
            x2={width - pad.right}
            y1={y(v)}
            y2={y(v)}
            stroke={v === 50 ? '#d9d9d9' : '#f0f0f0'}
            strokeDasharray={v === 50 ? '4 4' : undefined}
          />
          <text x={pad.left - 6} y={y(v) + 4} textAnchor="end" fontSize={10} fill="#999">
            {v}
          </text>
        </g>
      ))}
      {/* 平均线 */}
      <line
        x1={pad.left}
        x2={width - pad.right}
        y1={y(average)}
        y2={y(average)}
        stroke="#fa8c16"
        strokeDasharray="6 4"
      />
      <text x={width - pad.right} y={y(average) - 6} textAnchor="end" fontSize={10} fill="#fa8c16">
        平均 {average.toFixed(1)}
      </text>
      {/* 折线 + 点（点带 title 悬浮提示） */}
      <polyline points={linePath} fill="none" stroke="#1677ff" strokeWidth={2} />
      {points.map((p, i) => (
        <circle key={`${p.traceId}-${i}`} cx={x(i)} cy={y(p.score)} r={3.5} fill="#1677ff">
          <title>{`${p.traceId}  BHS=${p.score.toFixed(0)}  ${p.timestamp}`}</title>
        </circle>
      ))}
    </svg>
  );
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}
