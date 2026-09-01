import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Descriptions,
  Empty,
  Input,
  List,
  Modal,
  Space,
  Spin,
  Tag,
  Typography,
} from 'antd';
import type {
  HumanDecisionValue,
  PipelineJson,
  StageState,
} from '@/services/typings';
import { getPipeline } from '@/services/pipeline';
import {
  generateRequestId,
  retryStage,
  submitDecision,
} from '@/services/decision';
import StageStatusTag from '@/components/StageStatusTag';
import { STAGE_MODE_LABEL, sortStageIds } from '@/utils/statusMeta';
import { getErrorMessage, getHttpStatus } from '@/utils/error';
import {
  loadSavedProjectId,
  loadSavedReviewer,
  saveProjectId,
  saveReviewer,
} from '@/utils/storage';
import { loadCurrentUser } from '@/utils/auth';

interface DecisionModalState {
  stageId: string;
  decision: HumanDecisionValue;
  comment: string;
}

interface RetryModalState {
  stageId: string;
  reason: string;
}

/**
 * 阶段评审（Human-in-the-Loop）：按需求（projectId）列 needs-review 阶段 →
 * approve / reject / request-changes（POST /stages/:id/decisions，requestId 32 位 hex）；
 * failed/blocked 阶段 → 重跑（POST /stages/:id/retry）。提交后刷新 pipeline。
 * 嵌入模式（传 projectId）：锁定需求、隐藏 projectId 输入、评审人默认当前用户。
 */
export default function Approvals({ projectId: lockedProjectId }: { projectId?: string }) {
  const { message } = App.useApp();
  const [projectId, setProjectId] = useState<string>(() => lockedProjectId ?? loadSavedProjectId());
  const [reviewer, setReviewer] = useState<string>(() => loadCurrentUser()?.id ?? loadSavedReviewer());
  const [pipeline, setPipeline] = useState<PipelineJson | null>(null);
  const [loadedFor, setLoadedFor] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decisionModal, setDecisionModal] = useState<DecisionModalState | null>(
    null,
  );
  const [retryModal, setRetryModal] = useState<RetryModalState | null>(null);

  const reload = useCallback(
    async (pid: string) => {
      const trimmed = pid.trim();
      if (!trimmed) {
        setError('请输入 projectId');
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const data = await getPipeline(trimmed);
        setPipeline(data);
        setLoadedFor(trimmed);
        saveProjectId(trimmed);
      } catch (err) {
        setPipeline(null);
        if (getHttpStatus(err) === 404) {
          setError(`项目 "${trimmed}" 尚未启动（pipeline 404）— 请先在「看板」启动项目。`);
        } else {
          setError(getErrorMessage(err));
        }
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  // 嵌入模式：锁定 projectId 后自动加载评审队列；独立页模式不干预手动输入
  useEffect(() => {
    if (lockedProjectId !== undefined && lockedProjectId.trim() !== '') {
      setProjectId(lockedProjectId);
      void reload(lockedProjectId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedProjectId]);

  // 按规范顺序排序的阶段列表 + 三个视角的筛选
  const orderedStages = useMemo(() => {
    if (!pipeline) return [];
    return sortStageIds(Object.keys(pipeline.stages)).map(
      (stageId) => [stageId, pipeline.stages[stageId]] as const,
    );
  }, [pipeline]);

  const reviewStages = orderedStages.filter(
    ([, state]) => state.status === 'needs-review',
  );
  const retryableStages = orderedStages.filter(
    ([, state]) => state.status === 'failed' || state.status === 'blocked',
  );

  const submitDecisionForStage = async (
    stageId: string,
    decision: HumanDecisionValue,
    comment?: string,
  ) => {
    if (!reviewer.trim()) {
      message.error('请先填写评审人（reviewer）');
      return;
    }
    setSubmitting(true);
    try {
      await submitDecision({
        requestId: generateRequestId(),
        projectId: loadedFor,
        stageId,
        decision: {
          decision,
          reviewer: reviewer.trim(),
          comment,
          timestamp: new Date().toISOString(),
        },
      });
      message.success(`已提交「${decision}」到阶段 ${stageId}`);
      await reload(loadedFor);
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = (stageId: string) => {
    void submitDecisionForStage(stageId, 'approve');
  };

  const handleRetry = async () => {
    if (!retryModal) return;
    setSubmitting(true);
    try {
      await retryStage({
        requestId: generateRequestId(),
        projectId: loadedFor,
        stageId: retryModal.stageId,
        reason: retryModal.reason.trim() || undefined,
      });
      message.success(`已发起重跑：${retryModal.stageId}`);
      setRetryModal(null);
      await reload(loadedFor);
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const renderStageCard = (stageId: string, state: StageState) => {
    const needsReview = state.status === 'needs-review';
    const canRetry = state.status === 'failed' || state.status === 'blocked';
    return (
      <Card
        size="small"
        key={stageId}
        title={
          <Space size={8}>
            <span>{stageId}</span>
            <StageStatusTag status={state.status} />
          </Space>
        }
        extra={<Typography.Text type="secondary">{state.updatedAt}</Typography.Text>}
      >
        <Descriptions
          size="small"
          column={2}
          items={[
            {
              key: 'mode',
              label: '模式',
              children: STAGE_MODE_LABEL[state.mode] ?? state.mode,
            },
            {
              key: 'artifacts',
              label: '产物',
              children: state.artifacts.length
                ? state.artifacts.map((a) => (
                    <Tag key={a.artifactId} color="blue">
                      {a.artifactId}@{a.version}
                    </Tag>
                  ))
                : '（无）',
            },
          ]}
        />
        {state.failure && (
          <Alert
            type="error"
            showIcon
            style={{ marginTop: 8 }}
            message={`失败原因${state.failure.code ? `（${state.failure.code}）` : ''}：${state.failure.reason ?? '未知'}`}
          />
        )}
        {needsReview && (
          <Space style={{ marginTop: 12 }} wrap>
            <Button
              type="primary"
              disabled={submitting}
              onClick={() => handleApprove(stageId)}
            >
              通过
            </Button>
            <Button
              danger
              disabled={submitting}
              onClick={() =>
                setDecisionModal({ stageId, decision: 'reject', comment: '' })
              }
            >
              驳回
            </Button>
            <Button
              disabled={submitting}
              onClick={() =>
                setDecisionModal({
                  stageId,
                  decision: 'request-changes',
                  comment: '',
                })
              }
            >
              请求修改
            </Button>
          </Space>
        )}
        {canRetry && (
          <Space style={{ marginTop: 12 }} wrap>
            <Button
              type="primary"
              ghost
              disabled={submitting}
              onClick={() => setRetryModal({ stageId, reason: '' })}
            >
              重跑该阶段
            </Button>
          </Space>
        )}
      </Card>
    );
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card title="阶段评审">
        <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
          <Space wrap>
            {lockedProjectId === undefined ? (
              <Input.Search
                placeholder="projectId，如 demo-project"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                onSearch={() => void reload(projectId)}
                enterButton="加载评审队列"
                allowClear
                style={{ width: 300 }}
              />
            ) : (
              <Typography.Text type="secondary">按需求（{projectId}）加载评审队列</Typography.Text>
            )}
            <Input
              placeholder="评审人（reviewer）"
              value={reviewer}
              onChange={(e) => {
                setReviewer(e.target.value);
                saveReviewer(e.target.value);
              }}
              style={{ width: 200 }}
            />
          </Space>
          {error && <Alert type="error" showIcon message={error} />}
        </Space>
      </Card>

      <Card
        title="待评审"
        extra={
          <Typography.Text type="secondary">
            {reviewStages.length} 个阶段待人工把关
          </Typography.Text>
        }
      >
        {loading ? (
          <Spin style={{ display: 'block', padding: 48 }} />
        ) : pipeline ? (
          reviewStages.length ? (
            <List
              grid={{ gutter: 16, column: 1 }}
              dataSource={reviewStages}
              renderItem={([stageId, state]) => renderStageCard(stageId, state)}
            />
          ) : (
            <Empty description="暂无待评审阶段（needs-review）" />
          )
        ) : (
          <Empty description="输入 projectId 加载评审队列" />
        )}
      </Card>

      <Card
        title="失败 / 阻断（可重跑）"
        extra={
          <Typography.Text type="secondary">
            {retryableStages.length} 个阶段可重跑
          </Typography.Text>
        }
      >
        {loading ? (
          <Spin style={{ display: 'block', padding: 48 }} />
        ) : pipeline ? (
          retryableStages.length ? (
            <List
              grid={{ gutter: 16, column: 1 }}
              dataSource={retryableStages}
              renderItem={([stageId, state]) => renderStageCard(stageId, state)}
            />
          ) : (
            <Empty description="暂无失败 / 阻断阶段" />
          )
        ) : (
          <Empty description="输入 projectId 加载评审队列" />
        )}
      </Card>

      {/* 驳回 / 请求修改：附评论提交 */}
      <Modal
        title={
          decisionModal?.decision === 'reject' ? '驳回阶段' : '请求修改'
        }
        open={decisionModal !== null}
        okText="提交"
        confirmLoading={submitting}
        onOk={() => {
          if (decisionModal) {
            void submitDecisionForStage(
              decisionModal.stageId,
              decisionModal.decision,
              decisionModal.comment.trim() || undefined,
            );
            setDecisionModal(null);
          }
        }}
        onCancel={() => setDecisionModal(null)}
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Typography.Text>
            阶段：<Tag>{decisionModal?.stageId}</Tag>
          </Typography.Text>
          <Input.TextArea
            rows={4}
            placeholder="请填写评论 / 修改意见（将随决策一并提交）"
            value={decisionModal?.comment ?? ''}
            onChange={(e) =>
              setDecisionModal((prev) =>
                prev ? { ...prev, comment: e.target.value } : prev,
              )
            }
          />
        </Space>
      </Modal>

      {/* 重跑：可选原因（F-403 作为改进输入） */}
      <Modal
        title="重跑阶段"
        open={retryModal !== null}
        okText="确认重跑"
        confirmLoading={submitting}
        onOk={() => void handleRetry()}
        onCancel={() => setRetryModal(null)}
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Typography.Text>
            阶段：<Tag>{retryModal?.stageId}</Tag>
          </Typography.Text>
          <Input.TextArea
            rows={3}
            placeholder="重跑原因（可选，将作为改进输入）"
            value={retryModal?.reason ?? ''}
            onChange={(e) =>
              setRetryModal((prev) =>
                prev ? { ...prev, reason: e.target.value } : prev,
              )
            }
          />
        </Space>
      </Modal>
    </Space>
  );
}
