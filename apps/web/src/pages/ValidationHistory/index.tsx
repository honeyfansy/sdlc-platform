import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Card, Empty, Select, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { getRequirements, getUsers, type Requirement, type User } from '@/services/org';
import {
  exportValidationHistory,
  listValidationHistoryPage,
  type ValidationRecord,
} from '@/services/validation-history';
import { fmtLocalTime } from '@/utils/time';
import { stageLabel } from '@/utils/stages';
import { userLabel } from '@/utils/users';

const { Text } = Typography;

const OUTCOME_META: Record<ValidationRecord['outcome'], { label: string; color: string }> = {
  pass: { label: '通过', color: 'success' },
  block: { label: '不通过', color: 'error' },
  flag: { label: '风险标记', color: 'warning' },
};

/** violations diff（A=旧记录，B=新记录）：added 新增 / removed 消失 / unchanged 未变。 */
function diffViolations(a: ValidationRecord, b: ValidationRecord) {
  const aSet = new Set(a.violations);
  const bSet = new Set(b.violations);
  return {
    removed: a.violations.filter((v) => !bSet.has(v)),
    added: b.violations.filter((v) => !aSet.has(v)),
    unchanged: b.violations.filter((v) => aSet.has(v)),
  };
}

/**
 * 缺口⑤ 校验历史：选需求（项目）看所有阶段的校验记录（outcome / violations / 时间），
 * 两条记录 diff 比对（violations 差异），导出 JSON / CSV 下载。
 *
 * 两种模式：
 * - 独立页（不传 projectId）：顶部「选择需求（项目）」下拉，可自由切换需求；
 * - 嵌入（传 projectId）：锁定该需求，隐藏「选择需求（项目）」下拉（只读显示需求标题）。
 */
interface ValidationHistoryProps {
  /** 嵌入模式：指定 projectId 后隐藏「选择需求」下拉，锁定该需求 */
  projectId?: string;
}

export default function ValidationHistory({ projectId: lockedProjectId }: ValidationHistoryProps) {
  const { message } = App.useApp();
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>(lockedProjectId);
  const [stageId, setStageId] = useState<string>();
  const [records, setRecords] = useState<ValidationRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [loading, setLoading] = useState(false);
  /** diff 比对：A=旧记录 id，B=新记录 id（两条才比对）。 */
  const [compareA, setCompareA] = useState<string>();
  const [compareB, setCompareB] = useState<string>();

  const stages = useMemo(() => {
    const seen: string[] = [];
    for (const r of records) {
      if (!seen.includes(r.stageId)) seen.push(r.stageId);
    }
    return seen;
  }, [records]);

  useEffect(() => {
    getRequirements()
      .then((list) => setRequirements(list))
      .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
  }, [message]);

  // 嵌入模式：外部锁定 projectId 变化时同步；独立页模式不干预用户选择
  useEffect(() => {
    if (lockedProjectId !== undefined) setProjectId(lockedProjectId);
  }, [lockedProjectId]);

  // 用户 id → 用户名（裁决者显示；system / human 等非用户 id 回退原样显示）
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

  const load = useCallback(async (page = 1, pageSize = 10) => {
    if (projectId === undefined) return;
    setLoading(true);
    try {
      const res = await listValidationHistoryPage(
        page,
        pageSize,
        stageId ? { projectId, stageId } : { projectId },
      );
      setRecords(res.items);
      setTotal(res.total);
      setPage(res.page);
      setPageSize(res.pageSize);
      // 默认比对：最新（items[0]）vs 上一版（items[1]）
      setCompareA(res.items.length >= 2 ? res.items[1]?.id : undefined);
      setCompareB(res.items.length >= 1 ? res.items[0]?.id : undefined);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [message, projectId, stageId]);

  useEffect(() => {
    void load();
  }, [load]);

  const recordA = records.find((r) => r.id === compareA);
  const recordB = records.find((r) => r.id === compareB);
  const diff = recordA && recordB ? diffViolations(recordA, recordB) : null;

  const outcomeTag = (outcome: ValidationRecord['outcome']) => {
    const meta = OUTCOME_META[outcome];
    return <Tag color={meta.color}>{meta.label}</Tag>;
  };

  const recordLabel = (r: ValidationRecord) =>
    `${stageLabel(r.stageId)} · ${OUTCOME_META[r.outcome].label} · ${fmtLocalTime(r.timestamp)}`;

  const columns: ColumnsType<ValidationRecord> = [
    {
      title: '时间',
      dataIndex: 'timestamp',
      key: 'timestamp',
      width: 190,
      render: (v: string) => fmtLocalTime(v),
    },
    { title: '阶段', dataIndex: 'stageId', key: 'stageId', width: 120, render: stageLabel },
    { title: '结论', dataIndex: 'outcome', key: 'outcome', width: 100, render: outcomeTag },
    { title: '裁决者', dataIndex: 'decidedBy', key: 'decidedBy', width: 100, render: (v: string) => userNameOf(v) },
    {
      title: '产物版本',
      dataIndex: 'artifactVersion',
      key: 'artifactVersion',
      width: 110,
      render: (v?: string) => v ?? '-',
    },
    {
      title: '违规明细',
      dataIndex: 'violations',
      key: 'violations',
      render: (violations: string[]) =>
        Array.isArray(violations) && violations.length > 0 ? (
          <Space direction="vertical" size={2}>
            {violations.map((v) => (
              <Text key={v} type={violations.length > 0 ? 'danger' : undefined} style={{ fontSize: 12 }}>
                · {v}
              </Text>
            ))}
          </Space>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
  ];

  const handleExport = async (format: 'json' | 'csv') => {
    if (projectId === undefined) return;
    try {
      await exportValidationHistory(projectId, format);
      message.success(`已导出 ${format.toUpperCase()}（${records.length} 条校验记录）`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card
        title="校验历史（缺口⑤）"
        extra={
          <Space>
            <Button
              disabled={projectId === undefined}
              onClick={() => void handleExport('json')}
            >
              导出 JSON
            </Button>
            <Button
              disabled={projectId === undefined}
              onClick={() => void handleExport('csv')}
            >
              导出 CSV
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="每次校验（门禁 pass/flag/block、manual 阶段 post hook 自检）都留痕"
          description={
            <>
              选一条需求查看其所有阶段的校验记录（新→旧）：<b>哪次不通过、原因（violations）
              是什么</b>。选中两条记录可 diff 比对违规明细差异；支持导出 JSON / CSV 下载。
            </>
          }
        />
        <Space wrap style={{ marginBottom: 16 }}>
          {lockedProjectId === undefined ? (
            <Select
              placeholder="选择需求（项目）"
              style={{ minWidth: 320 }}
              value={projectId}
              onChange={(v) => setProjectId(v)}
              options={requirements.map((r) => ({
                value: r.projectId,
                label: `${r.title}（${r.projectId}）`,
              }))}
              showSearch
              optionFilterProp="label"
            />
          ) : (
            <Text strong>
              {requirements.find((r) => r.projectId === projectId)?.title ?? projectId}
            </Text>
          )}
          <Select
            placeholder="全部阶段"
            allowClear
            style={{ minWidth: 160 }}
            value={stageId}
            onChange={(v) => setStageId(v ?? undefined)}
            options={stages.map((s) => ({ value: s, label: stageLabel(s) }))}
            disabled={projectId === undefined}
          />
          <Button onClick={() => void load()} loading={loading} disabled={projectId === undefined}>
            刷新
          </Button>
        </Space>

        {projectId === undefined ? (
          <Empty description="先选择一条需求，查看它所有阶段的校验记录" />
        ) : (
          <Table<ValidationRecord>
            rowKey="id"
            loading={loading}
            columns={columns}
            dataSource={records}
            pagination={{
              current: page,
              pageSize,
              total,
              showSizeChanger: true,
              showTotal: (t) => `共 ${t} 条`,
              onChange: (p, ps) => void load(p, ps),
            }}
            locale={{ emptyText: '该需求暂无校验记录（引擎未启动或未配置校验历史）' }}
          />
        )}
      </Card>

      <Card title="diff 比对（violations 差异）" size="small">
        <Space wrap style={{ marginBottom: 12 }}>
          <Select
            placeholder="旧记录（A）"
            style={{ minWidth: 260 }}
            value={compareA}
            onChange={(v) => setCompareA(v ?? undefined)}
            options={records.map((r) => ({ value: r.id, label: recordLabel(r) }))}
            disabled={records.length === 0}
          />
          <Text type="secondary">→</Text>
          <Select
            placeholder="新记录（B）"
            style={{ minWidth: 260 }}
            value={compareB}
            onChange={(v) => setCompareB(v ?? undefined)}
            options={records.map((r) => ({ value: r.id, label: recordLabel(r) }))}
            disabled={records.length === 0}
          />
        </Space>
        {diff === null ? (
          <Empty description="选择两条记录（默认：最新 vs 上一版）后比对 violations 差异" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <Space direction="vertical" size={4} style={{ display: 'flex' }}>
            <Text>
              结论：{OUTCOME_META[recordA!.outcome].label} →{' '}
              {OUTCOME_META[recordB!.outcome].label} ｜ 裁决者：{userNameOf(recordA!.decidedBy)} →{' '}
              {userNameOf(recordB!.decidedBy)}
            </Text>
            {diff.removed.length === 0 && diff.added.length === 0 ? (
              <Text type="secondary">两条记录违规明细一致（无差异）</Text>
            ) : (
              <>
                {diff.added.map((v) => (
                  <Text key={`add-${v}`} type="success">
                    + {v}
                  </Text>
                ))}
                {diff.removed.map((v) => (
                  <Text key={`rm-${v}`} type="danger">
                    - {v}
                  </Text>
                ))}
              </>
            )}
            {diff.unchanged.length > 0 && (
              <Text type="secondary">（未变化 {diff.unchanged.length} 条）</Text>
            )}
          </Space>
        )}
      </Card>
    </Space>
  );
}
