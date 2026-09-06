import { useEffect, useMemo, useState } from 'react';
import { Alert, Empty, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { getPipeline } from '@/services/pipeline';
import type { ArtifactRef, GitRef, PipelineJson } from '@/services/typings';
import { getErrorMessage, getHttpStatus } from '@/utils/error';
import { stageLabel } from '@/utils/stages';
import ArtifactContentButton from '@/components/ArtifactContentButton';
import GitRefCard from '@/components/GitRefCard';

/** 产物类型 → 中文（未知类型原样展示）。 */
const ARTIFACT_TYPE_LABELS: Record<string, string> = {
  'req-doc': '需求文档',
  'arch-doc': '架构文档',
  code: '代码',
  'test-case': '测试用例',
  'test-strategy': '测试策略',
  doc: '文档',
};

/** 摊平后的产物行：ArtifactRef + 来源阶段 stageId（Record 的 key）。 */
type PipelineArtifactRow = ArtifactRef & { stageId: string };

/** S2：分支引用产物（git 产物阶段无文件行，独立于摊平表格展示）。 */
interface PipelineGitRefRow {
  stageId: string;
  gitRef: GitRef;
}

/**
 * 需求产物：读取该需求（projectId）的 pipeline，把所有 stage 的 artifacts
 * 摊平成一张表（每行带 stageId）；S2 git 产物阶段（develop 等）无文件产物，
 * 其 GitLab 分支引用在表格上方单独汇总展示。未启动（GET pipeline → 404）或
 * 无任何产物时显示 Empty。
 */
export default function RequirementArtifacts({ projectId }: { projectId: string }) {
  const [loading, setLoading] = useState(true);
  const [notStarted, setNotStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<PipelineArtifactRow[]>([]);
  const [refs, setRefs] = useState<PipelineGitRefRow[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setNotStarted(false);
    setError(null);
    setRows([]);
    setRefs([]);
    getPipeline(projectId)
      .then((pipeline: PipelineJson) => {
        if (cancelled) return;
        setRows(
          Object.entries(pipeline.stages).flatMap(([stageId, state]) =>
            (state.artifacts ?? []).map((artifact) => ({ ...artifact, stageId })),
          ),
        );
        setRefs(
          Object.entries(pipeline.stages).flatMap(([stageId, state]) =>
            state.gitRef !== undefined ? [{ stageId, gitRef: state.gitRef }] : [],
          ),
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (getHttpStatus(err) === 404) {
          setNotStarted(true);
        } else {
          setError(getErrorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const columns: ColumnsType<PipelineArtifactRow> = useMemo(
    () => [
      {
        title: '阶段',
        dataIndex: 'stageId',
        key: 'stageId',
        width: 110,
        render: (stageId: string) => stageLabel(stageId),
      },
      {
        title: '类型',
        dataIndex: 'type',
        key: 'type',
        width: 100,
        render: (type: ArtifactRef['type']) => (
          <Tag>{ARTIFACT_TYPE_LABELS[type] ?? type}</Tag>
        ),
      },
      {
        title: '产物 ID',
        dataIndex: 'artifactId',
        key: 'artifactId',
        ellipsis: { showTitle: false },
        render: (artifactId: string) => (
          <Tooltip title={artifactId}>
            <span>{artifactId}</span>
          </Tooltip>
        ),
      },
      { title: '版本', dataIndex: 'version', key: 'version', width: 100 },
      {
        title: '血缘',
        key: 'basedOn',
        width: 260,
        render: (_: unknown, row: PipelineArtifactRow) => {
          const basedOn = row.metaHeader?.based_on;
          const entries = basedOn ? Object.entries(basedOn) : [];
          if (entries.length === 0) return '-';
          return (
            <Space wrap size={[4, 4]}>
              {entries.map(([k, v]) => (
                <Tag key={`${k}@${v}`}>
                  {k}@{v}
                </Tag>
              ))}
            </Space>
          );
        },
      },
      {
        title: 'checksum',
        dataIndex: 'checksum',
        key: 'checksum',
        width: 170,
        ellipsis: { showTitle: false },
        render: (checksum: string) => (
          <Tooltip title={checksum}>
            <Typography.Text code>
              {checksum.length > 12 ? `${checksum.slice(0, 12)}…` : checksum}
            </Typography.Text>
          </Tooltip>
        ),
      },
      {
        title: 'URI',
        dataIndex: 'uri',
        key: 'uri',
        ellipsis: { showTitle: false },
        render: (uri: string) => (
          <Tooltip title={uri}>
            <span>{uri}</span>
          </Tooltip>
        ),
      },
      {
        title: '操作',
        key: 'action',
        width: 170,
        render: (_, row) => (
          <ArtifactContentButton projectId={projectId} artifact={row} stageId={row.stageId} />
        ),
      },
    ],
    [projectId],
  );

  if (loading) {
    return (
      <div style={{ padding: 32, textAlign: 'center' }}>
        <Spin />
      </div>
    );
  }
  if (notStarted) {
    return <Empty description="该需求尚未启动流程，暂无产物" />;
  }
  if (error) {
    return <Alert type="error" showIcon message="产物加载失败" description={error} />;
  }
  if (rows.length === 0 && refs.length === 0) {
    return <Empty description="该需求暂无产物" />;
  }
  return (
    <Space direction="vertical" style={{ display: 'flex', width: '100%' }} size={8}>
      {refs.length > 0 && (
        <Space direction="vertical" size={4} style={{ display: 'flex' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            分支引用产物（代码已入 GitLab，可在对应阶段卡片查看/跳转）：
          </Typography.Text>
          {refs.map(({ stageId, gitRef }) => (
            <Space key={`${stageId}:${gitRef.commitSha}`} size={6} wrap align="start">
              <Tag color="purple">{stageLabel(stageId)}</Tag>
              <GitRefCard gitRef={gitRef} />
            </Space>
          ))}
        </Space>
      )}
      {rows.length > 0 && (
        <Table<PipelineArtifactRow>
          rowKey={(row) => `${row.stageId}:${row.artifactId}:${row.version}`}
          size="small"
          columns={columns}
          dataSource={rows}
          pagination={{ pageSize: 10, showSizeChanger: false }}
        />
      )}
    </Space>
  );
}
