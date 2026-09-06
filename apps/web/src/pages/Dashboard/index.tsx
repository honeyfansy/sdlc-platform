import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownOutlined } from '@ant-design/icons';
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
  Tag,
  Timeline,
  Typography,
} from 'antd';
import type {
  ArtifactRef,
  GitRef,
  HumanGateConfig,
  PipelineJson,
  StageAttempt,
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
import { getFlowTemplates } from '@/services/org';
import type { FlowTemplateNode } from '@/services/org';
import StageStatusTag from '@/components/StageStatusTag';
import {
  STAGE_MODE_LABEL,
  STAGE_STATUS_META,
  sortStageIds,
} from '@/utils/statusMeta';
import { getErrorMessage, getHttpStatus } from '@/utils/error';
import { loadSavedProjectId, saveProjectId } from '@/utils/storage';
import { fmtLocalTime } from '@/utils/time';
import { stageLabel } from '@/utils/stages';
import StageInputPanel from '@/components/StageInputPanel';
import ArtifactStageList from '@/components/ArtifactStageList';

/** 需求 lifecycle → 状态展示（与需求列表 LIFECYCLE_META 同语义；未知值原样展示）。 */
const LIFECYCLE_META: Record<string, { label: string; color: string }> = {
  draft: { label: '新建', color: 'default' },
  active: { label: '进行中', color: 'processing' },
  done: { label: '已完成', color: 'success' },
  archived: { label: '已归档', color: 'default' },
  cancelled: { label: '已取消', color: 'error' },
};

/**
 * 看板：项目执行总览（契约#6 Dashboard 数据协议）。
 * 输入 projectId → start（POST /projects/:id/start）+ pipeline（GET /projects/:id/pipeline），
 * 拉取 flow 模板（templateRef.id → getFlowTemplates）解析 dependsOn，按拓扑层级
 * 「分层并行」展示各阶段 status：blocked/failed 标红、needs-review 标橙。
 * 模板拉取失败/空 nodes → 回退 sortStageIds 线性排序（每阶段独占一层）。
 * 嵌入模式（传 projectId）：锁定需求、隐藏 projectId 输入、自动加载。
 *
 * 顶部状态双 Tag：
 *  - 需求状态（lifecycle，嵌入时由宿主传入；独立页不显示）——与需求列表「状态」列一致；
 *  - 引擎运行态（workflow 是否在跑）——独立于需求完成度，completed 项目=未运行但需求可能已完成。
 */
export default function Dashboard({
  projectId: lockedProjectId,
  lifecycle,
  requirementId,
}: {
  projectId?: string;
  /** 需求 lifecycle（draft/active/done/…；与需求列表状态列同源，仅嵌入需求详情时传入）。 */
  lifecycle?: string;
  /** 需求 id（嵌入时传入；看板据此读取各阶段人上传文档作为「输入」展示）。 */
  requirementId?: string;
}) {
  const { message } = App.useApp();
  const [projectId, setProjectId] = useState<string>(() => {
    if (lockedProjectId) return lockedProjectId;
    // 从需求列表跳转时带 ?projectId=；否则回退到上次保存的 projectId
    const q = new URLSearchParams(window.location.search);
    return q.get('projectId') ?? loadSavedProjectId();
  });
  const [pipeline, setPipeline] = useState<PipelineJson | null>(null);
  const [stageConfigs, setStageConfigs] = useState<Record<string, StageConfig> | null>(null);
  // flow 模板节点（DAG 依赖来源）；null = 拉取失败/空 → 回退线性排序
  const [templateNodes, setTemplateNodes] = useState<FlowTemplateNode[] | null>(null);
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
        // 拉取 flow 模板（DAG 依赖）→ 计算拓扑层级展示并行；失败/空 nodes → 回退线性排序
        let nodes: FlowTemplateNode[] | null = null;
        try {
          const templates = await getFlowTemplates(data.templateRef.id);
          // 优先按 templateRef.version 精确匹配，找不到则取第一条（接口版本 新→旧）
          const match =
            templates.find((t) => t.version === data.templateRef.version) ?? templates[0];
          const list = match?.nodes ?? [];
          if (list.length > 0) nodes = list;
        } catch {
          nodes = null;
        }
        setTemplateNodes(nodes);
      } catch (err) {
        setPipeline(null);
        setRunning(null);
        setStageConfigs(null);
        setTemplateNodes(null);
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

  // 拓扑层级：level → stageId[]（同层并行）。有模板节点 → 按 dependsOn 计算 DAG 层级；
  // 无模板（拉取失败/空）→ 回退 sortStageIds 线性顺序，每个 stage 独占一层。
  const stageLevels = useMemo<Record<number, string[]>>(() => {
    if (!pipeline) return {};
    const stageIds = Object.keys(pipeline.stages);
    if (templateNodes && templateNodes.length > 0) {
      const all = computeStageLevels(templateNodes);
      const present: Record<number, string[]> = {};
      const covered = new Set<string>();
      const levelKeys = Object.keys(all)
        .map(Number)
        .sort((a, b) => a - b);
      for (const level of levelKeys) {
        const ids = all[level]
          .filter((id) => stageIds.includes(id))
          .sort((a, b) => a.localeCompare(b));
        if (ids.length > 0) {
          present[level] = ids;
          for (const id of ids) covered.add(id);
        }
      }
      // 模板未声明但 pipeline 里存在的 stage（模板差异/裁剪）追加到末层，避免丢失
      const rest = sortStageIds(stageIds.filter((id) => !covered.has(id)));
      if (rest.length > 0) {
        const presentKeys = Object.keys(present)
          .map(Number)
          .sort((a, b) => a - b);
        const lastLevel = presentKeys.length > 0 ? presentKeys[presentKeys.length - 1] : -1;
        present[lastLevel + 1] = rest;
      }
      return present;
    }
    const linear: Record<number, string[]> = {};
    sortStageIds(stageIds).forEach((id, i) => {
      linear[i] = [id];
    });
    return linear;
  }, [pipeline, templateNodes]);

  // 阶段展示顺序：按 level 升序、同 level 按 stageId 字典序（与层级流一致），Timeline 复用
  const orderedStages = useMemo(() => {
    if (!pipeline) return [];
    const order = Object.keys(stageLevels)
      .map(Number)
      .sort((a, b) => a - b)
      .flatMap((level) => stageLevels[level]);
    return order.map((stageId) => [stageId, pipeline.stages[stageId]] as const);
  }, [pipeline, stageLevels]);

  // 每阶段「输入 = 上游已完成阶段产物」（dependsOn done 阶段的 artifacts）。
  // 与引擎语义一致（buildStageContext 的 stageInputs = 上游 done stages 的 artifacts）。
  const upstreamArtifactsByStage = useMemo<Record<string, ArtifactRef[]>>(() => {
    if (!pipeline || !templateNodes) return {};
    const out: Record<string, ArtifactRef[]> = {};
    for (const [stageId] of orderedStages) {
      const node = templateNodes.find((n) => n.stageId === stageId);
      const deps = node?.dependsOn?.map((d) => d.nodeId) ?? [];
      const list: ArtifactRef[] = [];
      for (const dep of deps) {
        const s = pipeline.stages[dep];
        if (s?.status === 'done') list.push(...(s.artifacts ?? []));
      }
      if (list.length > 0) out[stageId] = list;
    }
    return out;
  }, [pipeline, templateNodes, orderedStages]);

  // S2：每阶段「上游分支引用」（dependsOn done 阶段的 state.gitRef）——git 产物阶段
  // artifacts 为空，代码输入 = GitLab 分支引用，独立于文件产物透传给输入面板。
  const upstreamGitRefsByStage = useMemo<Record<string, GitRef[]>>(() => {
    if (!pipeline || !templateNodes) return {};
    const out: Record<string, GitRef[]> = {};
    for (const [stageId] of orderedStages) {
      const node = templateNodes.find((n) => n.stageId === stageId);
      const deps = node?.dependsOn?.map((d) => d.nodeId) ?? [];
      const list: GitRef[] = [];
      for (const dep of deps) {
        const s = pipeline.stages[dep];
        if (s?.status === 'done' && s.gitRef !== undefined) list.push(s.gitRef);
      }
      if (list.length > 0) out[stageId] = list;
    }
    return out;
  }, [pipeline, templateNodes, orderedStages]);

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
            {lifecycle !== undefined && (
              <Tag color={LIFECYCLE_META[lifecycle]?.color ?? 'default'}>
                需求状态：{LIFECYCLE_META[lifecycle]?.label ?? lifecycle}
              </Tag>
            )}
            {running !== null &&
              (running ? (
                <Tag color="processing">引擎运行中</Tag>
              ) : (
                <Tag>引擎未运行</Tag>
              ))}
            {running !== null && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                （引擎运行态 ≠ 需求状态：流程跑完后引擎停止，但需求可能是已完成）
              </Typography.Text>
            )}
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
            <StageLevelFlow levels={stageLevels} stages={pipeline.stages} />
            <Timeline
              mode="left"
              items={orderedStages.map(([stageId, state]) => ({
                color: STAGE_STATUS_META[state.status].timelineColor,
                label: (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {fmtLocalTime(state.updatedAt)}
                  </Typography.Text>
                ),
                children: (
                  <StageDetail
                    stageId={stageId}
                    state={state}
                    stageConfig={stageConfigs?.[stageId]}
                    projectId={projectId}
                    requirementId={requirementId}
                    upstreamArtifacts={upstreamArtifactsByStage[stageId] ?? []}
                    upstreamGitRefs={upstreamGitRefsByStage[stageId] ?? []}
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

/**
 * 依据 FlowTemplate 节点 dependsOn 计算 DAG 拓扑层级：
 *   level(node) = 0（无依赖）或 1 + max(level(dep.nodeId))；
 * 同层 stage 视为可并行。递归 + memo；依赖节点不在 nodes 里（被裁剪/可选分支）则跳过；
 * 出现环时给递增序号兜底，保证不陷入死循环、不崩。
 */
function computeStageLevels(nodes: FlowTemplateNode[]): Record<number, string[]> {
  const byStage = new Map<string, FlowTemplateNode>();
  for (const node of nodes) byStage.set(node.stageId, node);

  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  let fallbackSeq = 0;

  const levelOf = (stageId: string): number => {
    const cached = memo.get(stageId);
    if (cached !== undefined) return cached;
    if (visiting.has(stageId)) {
      // 环：兜底递增序号
      const seq = fallbackSeq++;
      memo.set(stageId, seq);
      return seq;
    }
    visiting.add(stageId);
    const node = byStage.get(stageId);
    let level = 0;
    if (node && node.dependsOn && node.dependsOn.length > 0) {
      let maxDep = -1;
      for (const dep of node.dependsOn) {
        // 依赖节点不在 nodes 里 → 跳过（忽略可选与否，简单起见全算）
        if (!byStage.has(dep.nodeId)) continue;
        const depLevel = levelOf(dep.nodeId);
        if (depLevel > maxDep) maxDep = depLevel;
      }
      level = maxDep + 1;
    }
    visiting.delete(stageId);
    memo.set(stageId, level);
    return level;
  };

  for (const node of nodes) levelOf(node.stageId);

  const levels: Record<number, string[]> = {};
  for (const node of nodes) {
    const level = memo.get(node.stageId) ?? 0;
    (levels[level] ??= []).push(node.stageId);
  }
  return levels;
}

/**
 * 分层并行「层级流」：按 DAG 拓扑层级（level 0 → N）从上到下渲染，
 * 同层 stage 并排（视为可并行），层间用向下箭头示意流向。
 * 纯静态展示，阶段状态详情见下方 Timeline。
 */
function StageLevelFlow({
  levels,
  stages,
}: {
  levels: Record<number, string[]>;
  stages: Record<string, StageState>;
}) {
  const levelKeys = Object.keys(levels)
    .map(Number)
    .sort((a, b) => a - b);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
      {levelKeys.map((level, index) => (
        <Fragment key={level}>
          {index > 0 && <LevelConnector />}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'center',
              gap: 12,
              width: '100%',
            }}
          >
            {levels[level].map((stageId) => {
              const state = stages[stageId];
              return (
                <Card key={stageId} size="small" style={{ minWidth: 132, textAlign: 'center' }}>
                  <Space
                    direction="vertical"
                    size={6}
                    style={{ display: 'flex', alignItems: 'center' }}
                  >
                    <Typography.Text strong>{stageLabel(stageId)}</Typography.Text>
                    <StageStatusTag status={state?.status ?? 'pending'} />
                  </Space>
                </Card>
              );
            })}
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/** 层与层之间的向下流向示意（短竖线 + 箭头）。 */
function LevelConnector() {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        lineHeight: 0,
        padding: '2px 0',
        color: '#bfbfbf',
      }}
    >
      <div style={{ width: 1, height: 8, background: '#d9d9d9' }} />
      <ArrowDownOutlined style={{ fontSize: 12 }} />
    </div>
  );
}

/** 单个阶段的详情卡片（状态 / 模式 / 人工把关档位 / 失败信息 / 门禁报告 / 输入 / 产物）。 */
function StageDetail({
  stageId,
  state,
  stageConfig,
  projectId,
  requirementId,
  upstreamArtifacts,
  upstreamGitRefs,
}: {
  stageId: string;
  state: StageState;
  stageConfig?: StageConfig;
  /** 项目 id：产物查看/下载需要（读取 sidecar 工作区内容）。 */
  projectId: string;
  /** 需求 id（嵌入时传入；非空则加载本阶段上传文档作为输入）。 */
  requirementId?: string;
  /** 上游已完成阶段产物（本阶段输入）。 */
  upstreamArtifacts: ArtifactRef[];
  /** S2：上游 done 阶段的分支引用产物（git 产物阶段输入，随输入面板一并展示）。 */
  upstreamGitRefs: GitRef[];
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
    { key: 'updatedAt', label: '更新时间', children: fmtLocalTime(state.updatedAt) },
    {
      key: 'inputs',
      label: '输入',
      children: (
        <StageInputPanel
          projectId={projectId}
          requirementId={requirementId}
          stageId={stageId}
          upstreamArtifacts={upstreamArtifacts}
          upstreamGitRefs={upstreamGitRefs}
        />
      ),
    },
    {
      key: 'artifacts',
      label: '产物',
      children: (
        <ArtifactStageList
          artifacts={state.artifacts}
          gitRef={state.gitRef}
          projectId={projectId}
          stageId={stageId}
        />
      ),
    },
  ];

  return (
    <Card size="small" title={stageLabel(stageId)}>
      <Descriptions size="small" column={1} items={items} />
      {state.failure && (state.status === 'failed' || state.status === 'blocked') && (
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
                  {state.failure.occurredAt ? ` @ ${fmtLocalTime(state.failure.occurredAt)}` : ''}
                </Typography.Text>
              )}
            </Space>
          }
        />
      )}
      {/* 历史失败留痕（成功后 failure 字段保留）：已不是失败态，展示中性提示，避免与门禁 pass 误冲突。 */}
      {state.failure &&
        state.status !== 'failed' &&
        state.status !== 'blocked' && (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 8 }}
            message={`曾失败已恢复（${state.failure.code ?? '未知'}），当前状态：${STAGE_STATUS_META[state.status]?.label ?? state.status}`}
            description={
              <Space direction="vertical" size={0}>
                <div>{state.failure.reason ?? '无失败原因'}</div>
                {state.failure.attempts !== undefined && (
                  <Typography.Text type="secondary">
                    失败尝试次数：{state.failure.attempts}
                    {state.failure.occurredAt ? ` @ ${fmtLocalTime(state.failure.occurredAt)}` : ''}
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
      {state.attempts && state.attempts.length > 0 && (
        <Card size="small" style={{ marginTop: 8 }} title={`尝试记录（${state.attempts.length} 次）`}>
          <Timeline
            items={state.attempts.map((attempt) => ({
              color: STAGE_STATUS_META[attempt.status].timelineColor,
              children: (
                <Space direction="vertical" size={4} style={{ display: 'flex' }}>
                  <Space size={6} wrap>
                    <Typography.Text strong>#{attempt.seq}</Typography.Text>
                    {attempt.trigger && (
                      <Tag color={ATTEMPT_TRIGGER_META[attempt.trigger]?.color ?? 'default'}>
                        {ATTEMPT_TRIGGER_META[attempt.trigger]?.label ?? attempt.trigger}
                      </Tag>
                    )}
                    <StageStatusTag status={attempt.status} />
                  </Space>
                  {attempt.failure && (
                    <Typography.Text type="danger">
                      {attempt.failure.code ?? '失败'}
                      {attempt.failure.reason ? `：${attempt.failure.reason}` : ''}
                      {attempt.failure.occurredAt ? ` @ ${fmtLocalTime(attempt.failure.occurredAt)}` : ''}
                    </Typography.Text>
                  )}
                  {attempt.gateReport && (
                    <Space size={4} wrap>
                      <Tag
                        color={
                          attempt.gateReport.decision === 'pass'
                            ? 'success'
                            : attempt.gateReport.decision === 'flag'
                              ? 'orange'
                              : 'red'
                        }
                      >
                        门禁：{attempt.gateReport.decision}
                      </Tag>
                      {attempt.gateReport.l1?.errors?.length ? (
                        <Typography.Text type="secondary">L1：{attempt.gateReport.l1.errors.join('；')}</Typography.Text>
                      ) : null}
                      {attempt.gateReport.l2?.violations?.length ? (
                        <Typography.Text type="secondary">L2：{attempt.gateReport.l2.violations.join('；')}</Typography.Text>
                      ) : null}
                    </Space>
                  )}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {fmtLocalTime(attempt.startedAt)}
                    {attempt.endedAt !== attempt.startedAt ? ` → ${fmtLocalTime(attempt.endedAt)}` : ''}
                  </Typography.Text>
                </Space>
              ),
            }))}
          />
        </Card>
      )}
    </Card>
  );
}

/** 尝试触发来源 → 中文（看板尝试记录标签；未知值原样展示）。 */
const ATTEMPT_TRIGGER_META: Record<string, { label: string; color: string }> = {
  initial: { label: '首次执行', color: 'default' },
  'auto-rework': { label: '自动回退', color: 'orange' },
  retry: { label: '显式重试', color: 'geekblue' },
  reject: { label: '人工打回', color: 'red' },
  'request-changes': { label: '要求修改', color: 'volcano' },
  transition: { label: '手动流转', color: 'purple' },
  approve: { label: '人工放行', color: 'green' },
};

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
