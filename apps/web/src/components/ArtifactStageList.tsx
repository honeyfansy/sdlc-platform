/**
 * ArtifactStageList —— 阶段产物统一渲染（插件化 #2：按产物形态分派）。
 *
 * 一个落点承接「分支引用(gitRef) vs 文件产物(artifacts)」的分派，消除
 * Dashboard/Approvals 里重复的「gitRef ? 卡片 : 文件列表」三元；未来新增产物形态
 * （文档卡、测试报告卡…）也在此处扩展，不必改每个消费页。
 *
 * - 有 gitRef → GitRefCard（代码产物 = GitLab 分支引用）；
 * - 有文件 artifacts → Tag +（非 compact 时）ArtifactContentButton 查看/下载；
 * - 两者皆无 → 「（无）」。
 */
import { Space, Tag, Typography } from 'antd';
import type { ArtifactRef, GitRef } from '@/services/typings';
import ArtifactContentButton from '@/components/ArtifactContentButton';
import GitRefCard from '@/components/GitRefCard';

interface ArtifactStageListProps {
  artifacts?: ArtifactRef[];
  gitRef?: GitRef;
  /** 非 compact 才渲染「查看/下载」按钮（需要 projectId/stageId 读 sidecar 内容）。 */
  projectId?: string;
  stageId?: string;
  /** 紧凑模式（Approvals 评审卡等只展示引用/标签，不带下载按钮）。 */
  compact?: boolean;
}

export default function ArtifactStageList({
  artifacts,
  gitRef,
  projectId,
  stageId,
  compact = false,
}: ArtifactStageListProps) {
  const files = artifacts ?? [];
  if (!gitRef && files.length === 0) {
    return <Typography.Text type="secondary">（无）</Typography.Text>;
  }
  return (
    <Space direction="vertical" size={4} style={{ display: 'flex' }}>
      {gitRef ? <GitRefCard gitRef={gitRef} size={compact ? 'small' : 'default'} /> : null}
      {files.map((a) => (
        <Space key={a.artifactId} size={6} wrap>
          <Tag color="blue" style={{ marginRight: 0, maxWidth: 300 }}>
            <Typography.Text ellipsis style={{ maxWidth: 260 }} title={a.uri}>
              {a.artifactId}@{a.version}
            </Typography.Text>
          </Tag>
          {!compact && projectId !== undefined && stageId !== undefined ? (
            <ArtifactContentButton projectId={projectId} artifact={a} stageId={stageId} />
          ) : null}
        </Space>
      ))}
    </Space>
  );
}
