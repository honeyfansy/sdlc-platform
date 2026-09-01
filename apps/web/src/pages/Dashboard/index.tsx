import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Descriptions,
  Empty,
  Input,
  Space,
  Spin,
  Steps,
  Tag,
  Timeline,
  Typography,
} from 'antd';
import type {
  HumanGateConfig,
  PipelineJson,
  StageConfig,
  StageState,
} from '@/services/typings';
import {
  getHealth,
  getPipeline,
  getRunning,
  getStageConfigs,
  startProject,
} from '@/services/pipeline';
import StageStatusTag from '@/components/StageStatusTag';
import {
  STAGE_MODE_LABEL,
  STAGE_STATUS_META,
  sortStageIds,
} from '@/utils/statusMeta';
import { getErrorMessage, getHttpStatus } from '@/utils/error';
import { loadSavedProjectId, saveProjectId } from '@/utils/storage';
import { stageLabel } from '@/utils/stages';

/**
 * 看板：项目执行总览（契约#6 Dashboard 数据协议）。
 * 输入 projectId → start（POST /projects/:id/start）+ pipeline（GET /projects/:id/pipeline），
 * 用 Steps/Timeline 展示各阶段 status：blocked/failed 标红、needs-review 标橙。
 * 嵌入模式（传 projectId）：锁定需求、隐藏 projectId 输入、自动加载。
 */
export default function Dashboard({ projectId: lockedProjectId }: { projectId?: string }) {
  const { message } = App.useApp();
  const [projectId, setProjectId] = useState<string>(() => {
    if (lockedProjectId) return lockedProjectId;
    // 从需求列表跳转时带 ?projectId=；否则回退到上次保存的 projectId
    const q = new URLSearchParams(window.location.search);
    return q.get('projectId') ?? loadSavedProjectId();
  });
  const [pipeline, setPipeline] = useState<PipelineJson | null>(null);
  const [stageConfigs, setStageConfigs] = useState<Record<string, StageConfig> | null>(null);
  const [running, setRunning] = useState<boolean | null>(null);
  const [loadedFor, setLoadedFor] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backendOk, setBackendOk] = useState<boolean | null>(null);

  // 挂载时探测后端可达性（health），失败只展示提示，不抛异常
  useEffect(() => {
    getHealth()
      .then(() => setBackendOk(true))
      .catch(() => setBackendOk(false));
  }, []);

  // 嵌入模式：锁定 projectId 后自动加载 pipeline
  useEffect(() => {
    if (lockedProjectId !== undefined && lockedProjectId.trim() !== '') {
      setProjectId(lockedProjectId);
      void loadPipeline(lockedProjectId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedProjectId]);

  const loadPipeline = useCallback(
    async (pid: string) => {
      const trimmed = pid.trim();
      if (!trimmed) {
        setError('请输入 projectId');
        return;
      }
      setLoading(true);
      setError(null);
      try {
        // pipeline 为主数据；running / stage-configs 失败不阻塞（如旧后端无该路由时容错）
        const [data, runningResult, configs] = await Promise.all([
          getPipeline(trimmed),
          getRunning(trimmed).catch(() => ({ running: false })),
          getStageConfigs(trimmed).catch(() => null),
        ]);
        setPipeline(data);
        setRunning(runningResult.running);
        setStageConfigs(configs);
        setLoadedFor(trimmed);
        saveProjectId(trimmed);
      } catch (err) {
        setPipeline(null);
        setRunning(null);
        setStageConfigs(null);
        if (getHttpStatus(err) === 404) {
          setError(`项目 "${trimmed}" 尚未启动（pipeline 404）— 请先点击「启动项目」。`);
        } else {
          setError(getErrorMessage(err));
        }
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const handleStart = async () => {
    const trimmed = projectId.trim();
    if (!trimmed) {
      setError('请输入 projectId');
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const result = await startProject(trimmed);
      saveProjectId(trimmed);
      if (result.alreadyRunning) {
        message.warning(
          `项目已在运行（REJECT_DUPLICATE 防双跑），沿用 workflowId=${result.workflowId}`,
        );
      } else {
        message.success(`已启动：workflowId=${result.workflowId}`);
      }
      await loadPipeline(trimmed);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  // 按规范顺序稳定排序阶段（PipelineJson.stages 是 Record，无显式顺序）
  const orderedStages = useMemo(() => {
    if (!pipeline) return [];
    return sortStageIds(Object.keys(pipeline.stages)).map(
      (stageId) => [stageId, pipeline.stages[stageId]] as const,
    );
  }, [pipeline]);

  const stepItems = orderedStages.map(([stageId, state]) => ({
    title: stageLabel(stageId),
    description: <StageStatusTag status={state.status} />,
    status: STAGE_STATUS_META[state.status].stepStatus,
  }));

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card title="项目执行总览">
        <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
          <Space wrap>
            {lockedProjectId === undefined ? (
              <Input.Search
                placeholder="projectId，如 demo-project"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                onSearch={() => void loadPipeline(projectId)}
                enterButton="刷新"
                allowClear
                style={{ width: 300 }}
              />
            ) : (
              <Typography.Text type="secondary">项目：{projectId}</Typography.Text>
            )}
            <Button type="primary" loading={starting} onClick={() => void handleStart()}>
              启动项目
            </Button>
          </Space>
          <Space wrap size={[8, 8]}>
            {backendOk === true && <Tag color="success">后端可达</Tag>}
            {backendOk === false && (
              <Tag color="error">后端不可达（请确认 @dlc/api 已启动）</Tag>
            )}
            {running !== null &&
              (running ? (
                <Tag color="processing">运行中</Tag>
              ) : (
                <Tag>未运行</Tag>
              ))}
            {loadedFor && (
              <Tag color="blue">已加载：{loadedFor}</Tag>
            )}
          </Space>
          {error && <Alert type="error" showIcon message={error} />}
        </Space>
      </Card>

      <Card
        title="流程状态"
        extra={
          pipeline && (
            <Space size={8}>
              <Typography.Text type="secondary">
                模板：{pipeline.templateRef.id}@{pipeline.templateRef.version}
              </Typography.Text>
              <Button
                size="small"
                loading={loading}
                onClick={() => void loadPipeline(loadedFor || projectId)}
              >
                刷新
              </Button>
            </Space>
          )
        }
      >
        {loading ? (
          <Spin tip="加载 pipeline…" style={{ display: 'block', padding: 48 }}>
            <div style={{ minHeight: 120 }} />
          </Spin>
        ) : pipeline ? (
          <Space direction="vertical" size="large" style={{ display: 'flex' }}>
            <Steps responsive size="small" items={stepItems} />
            <Timeline
              mode="left"
              items={orderedStages.map(([stageId, state]) => ({
                color: STAGE_STATUS_META[state.status].timelineColor,
                label: (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {state.updatedAt}
                  </Typography.Text>
                ),
                children: (
                  <StageDetail
                    stageId={stageId}
                    state={state}
                    stageConfig={stageConfigs?.[stageId]}
                  />
                ),
              }))}
            />
          </Space>
        ) : (
          <Empty
            description={
              error
                ? '加载失败，见上方错误提示'
                : '输入 projectId 并点击「启动项目」开始流程，或点击「刷新」拉取已启动项目的 pipeline'
            }
          />
        )}
      </Card>
    </Space>
  );
}

/** 单个阶段的详情卡片（状态 / 模式 / 人工把关档位 / 失败信息 / 门禁报告 / 产物）。 */
function StageDetail({
  stageId,
  state,
  stageConfig,
}: {
  stageId: string;
  state: StageState;
  stageConfig?: StageConfig;
}) {
  const modeLabel = STAGE_MODE_LABEL[state.mode] ?? state.mode;
  const items = [
    { key: 'mode', label: '模式', children: <Tag>{modeLabel}</Tag> },
    {
      key: 'status',
      label: '状态',
      children: <StageStatusTag status={state.status} />,
    },
    ...(stageConfig?.humanGate
      ? [
          {
            key: 'humanGate',
            label: '人工把关',
            children: <HumanGateTierTag humanGate={stageConfig.humanGate} />,
          },
        ]
      : []),
    { key: 'updatedAt', label: '更新时间', children: state.updatedAt },
    {
      key: 'artifacts',
      label: '产物',
      children: state.artifacts.length ? (
        <Space wrap size={[4, 4]}>
          {state.artifacts.map((a) => (
            <Tag key={a.artifactId} color="blue" style={{ maxWidth: 320 }}>
              <Typography.Text ellipsis style={{ maxWidth: 280 }} title={a.uri}>
                {a.artifactId}@{a.version}
              </Typography.Text>
            </Tag>
          ))}
        </Space>
      ) : (
        <Typography.Text type="secondary">（无）</Typography.Text>
      ),
    },
  ];

  return (
    <Card size="small" title={stageLabel(stageId)}>
      <Descriptions size="small" column={1} items={items} />
      {state.failure && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 8 }}
          message={`阶段失败${state.failure.code ? `（${state.failure.code}）` : ''}${state.failure.retryable === false ? '（不可重试）' : ''}`}
          description={
            <Space direction="vertical" size={0}>
              <div>{state.failure.reason ?? '无失败原因'}</div>
              {state.failure.attempts !== undefined && (
                <Typography.Text type="secondary">
                  尝试次数：{state.failure.attempts}
                  {state.failure.occurredAt ? ` @ ${state.failure.occurredAt}` : ''}
                </Typography.Text>
              )}
            </Space>
          }
        />
      )}
      {state.gateReport && (
        <Descriptions
          size="small"
          column={1}
          style={{ marginTop: 8 }}
          title="门禁报告"
          items={[
            {
              key: 'decision',
              label: '门禁结论',
              children: (
                <Space size={8}>
                  <Tag
                    color={
                      state.gateReport.decision === 'pass'
                        ? 'success'
                        : state.gateReport.decision === 'flag'
                          ? 'orange'
                          : 'red'
                    }
                  >
                    {state.gateReport.decision}
                  </Tag>
                  <Typography.Text type="secondary">
                    由 {state.gateReport.decidedBy} 裁决
                  </Typography.Text>
                </Space>
              ),
            },
            ...(state.gateReport.l1?.errors?.length
              ? [
                  {
                    key: 'l1',
                    label: 'L1 校验',
                    children: state.gateReport.l1.errors.join('；'),
                  },
                ]
              : []),
            ...(state.gateReport.l2?.violations?.length
              ? [
                  {
                    key: 'l2',
                    label: 'L2 规则',
                    children: state.gateReport.l2.violations.join('；'),
                  },
                ]
              : []),
            ...(state.gateReport.l3
              ? [
                  {
                    key: 'l3',
                    label: 'L3 评估',
                    children: `score=${state.gateReport.l3.score ?? '-'} risk=${state.gateReport.l3.risk ?? '-'}${state.gateReport.l3.flagged ? '（flagged）' : ''}`,
                  },
                ]
              : []),
          ]}
        />
      )}
    </Card>
  );
}

/** 人工把关三档徽标（契约#4 HumanGateConfig.tier，WBS 4.3）。 */
const HUMAN_GATE_TIER_META: Record<string, { label: string; color: string }> = {
  auto: { label: 'auto 自动（10% 抽检）', color: 'default' },
  conditional: { label: 'conditional 条件暂停（高危出口）', color: 'orange' },
  boundary: { label: 'boundary 边界必验', color: 'red' },
};

function HumanGateTierTag({ humanGate }: { humanGate: HumanGateConfig }) {
  if (humanGate.enabled !== true) {
    return <Tag>未开启</Tag>;
  }
  // 未标 tier 默认 boundary（向后兼容：enabled 即强制人工）。
  const tier = humanGate.tier ?? 'boundary';
  const meta = HUMAN_GATE_TIER_META[tier] ?? HUMAN_GATE_TIER_META.boundary;
  return (
    <Space size={4} wrap>
      <Tag color={meta.color}>{meta.label}</Tag>
      {humanGate.blocking === true && <Tag color="red">阻断式</Tag>}
      {humanGate.reviewerRoles && humanGate.reviewerRoles.length > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          评审角色：{humanGate.reviewerRoles.join('、')}
        </Typography.Text>
      )}
    </Space>
  );
}
