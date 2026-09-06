import { useCallback, useEffect, useState } from 'react';
import { App, Button, Modal, Space, Spin, Tag, Typography } from 'antd';
import { FileTextOutlined, EyeOutlined, DownloadOutlined } from '@ant-design/icons';
import type { ArtifactRef, GitRef } from '@/services/typings';
import {
  listStageDocuments,
  type StageDocument,
} from '@/services/stage-document';
import ArtifactContentButton from '@/components/ArtifactContentButton';
import GitRefCard from '@/components/GitRefCard';
import { fmtLocalTime } from '@/utils/time';

const CONTENT_TYPE_META: Record<StageDocument['contentType'], { label: string; color: string }> = {
  paste: { label: '粘贴', color: 'blue' },
  file: { label: '上传文件', color: 'purple' },
};

/**
 * 阶段「输入」面板（看板用）：上游已完成阶段产物 + 本阶段人上传/粘贴文档。
 * - 上游产物：dependsOn done 阶段 artifacts（可查看/下载）；
 * - 上游分支引用（S2）：dependsOn done 阶段 state.gitRef（develop 等 git 产物阶段
 *   artifacts 为空、产物 = GitLab 分支引用 —— 传给本面板避免「上游产物」整块静默消失）；
 * - 本阶段文档：listStageDocuments 懒加载，按 docKey 取最新版本列出（docType/docName/版本），
 *   点「查看」弹窗读正文（文档 content 直接返回，走阶段文档接口），可下载原文件。
 */
export default function StageInputPanel({
  projectId,
  requirementId,
  stageId,
  upstreamArtifacts,
  upstreamGitRefs,
}: {
  projectId: string;
  /** 需求 id：非空才加载本阶段文档（独立看板页无需求上下文时仅显示上游产物）。 */
  requirementId?: string;
  stageId: string;
  /** 上游已完成阶段产物（来自 pipeline stages，无额外请求）。 */
  upstreamArtifacts: ArtifactRef[];
  /** S2：上游 done 阶段的分支引用产物（git 产物阶段 artifacts 空、引用在此）。 */
  upstreamGitRefs?: GitRef[];
}) {
  const { message } = App.useApp();
  const [docs, setDocs] = useState<StageDocument[] | null>(null); // null=未加载
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [preview, setPreview] = useState<StageDocument>();

  const loadDocs = useCallback(async () => {
    if (!requirementId) return;
    setLoadingDocs(true);
    try {
      setDocs(await listStageDocuments(requirementId, stageId));
    } catch (err) {
      setDocs([]);
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDocs(false);
      setLoaded(true);
    }
  }, [requirementId, stageId, message]);

  useEffect(() => {
    setDocs(null);
    setLoaded(false);
    setPreview(undefined);
  }, [requirementId, stageId]);

  // 按 docType → docKey 取最新版本（服务端返回新→旧）
  const latestByDoc = (docs ?? [])
    .filter((d) => (d.docType ?? 'default') !== undefined)
    .reduce<StageDocument[]>((acc, d) => {
      const key = `${d.docType ?? 'default'}:${d.docKey ?? d.id}`;
      const exists = acc.findIndex(
        (x) => `${x.docType ?? 'default'}:${x.docKey ?? x.id}` === key,
      );
      if (exists === -1) acc.push(d); // 列表新→旧，首个即最新
      return acc;
    }, []);

  const downloadDoc = (doc: StageDocument) => {
    const blob = new Blob([doc.content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${doc.docName || doc.title || doc.version || 'doc'}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const upstreamRefs = upstreamGitRefs ?? [];
  const hasAny = upstreamArtifacts.length > 0 || upstreamRefs.length > 0 || latestByDoc.length > 0;
  if (!hasAny && !requirementId) {
    return <Typography.Text type="secondary">（无上游输入）</Typography.Text>;
  }

  return (
    <Space direction="vertical" size={6} style={{ display: 'flex', width: '100%' }}>
      {/* 上游分支引用（S2：git 产物阶段上游 = GitLab 分支引用，非文件产物） */}
      {upstreamRefs.length > 0 ? (
        <Space direction="vertical" size={4} style={{ display: 'flex' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            上游分支引用（代码输入）：
          </Typography.Text>
          {upstreamRefs.map((g) => (
            <GitRefCard key={`${g.repo}:${g.branch}:${g.commitSha}`} gitRef={g} />
          ))}
        </Space>
      ) : null}

      {/* 上游产物 */}
      {upstreamArtifacts.length > 0 ? (
        <Space direction="vertical" size={4} style={{ display: 'flex' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            上游产物（本阶段输入）：
          </Typography.Text>
          {upstreamArtifacts.map((a) => (
            <Space key={a.artifactId} size={6} wrap>
              <Tag color="geekblue" style={{ marginRight: 0, maxWidth: 280 }}>
                <Typography.Text ellipsis style={{ maxWidth: 240 }} title={a.uri}>
                  {a.artifactId}@{a.version}
                </Typography.Text>
              </Tag>
              <ArtifactContentButton projectId={projectId} artifact={a} stageId={a.stage} />
            </Space>
          ))}
        </Space>
      ) : null}

      {/* 本阶段上传文档（懒加载） */}
      {requirementId ? (
        <Space direction="vertical" size={4} style={{ display: 'flex' }}>
          <Space size={8} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              本阶段输入文档：
            </Typography.Text>
            {!loaded ? (
              <Button size="small" loading={loadingDocs} onClick={() => void loadDocs()}>
                {docs === null ? '查看阶段文档' : '刷新'}
              </Button>
            ) : latestByDoc.length === 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                暂无（见「阶段文档」Tab）
              </Typography.Text>
            ) : null}
          </Space>
          {loaded &&
            latestByDoc.map((doc) => (
              <Space key={`${doc.docType}:${doc.docKey ?? doc.id}`} size={6} wrap>
                <Tag color={CONTENT_TYPE_META[doc.contentType]?.color} style={{ marginRight: 0 }}>
                  {doc.docName ?? doc.title}
                </Tag>
                <Tag style={{ marginRight: 0 }}>{doc.docType ?? 'default'}</Tag>
                <Tag style={{ marginRight: 0 }}>{doc.version ?? 'v?'}</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {fmtLocalTime(doc.uploadedAt)}
                </Typography.Text>
                <Button size="small" icon={<EyeOutlined />} onClick={() => setPreview(doc)}>
                  查看
                </Button>
                <Button size="small" icon={<DownloadOutlined />} onClick={() => downloadDoc(doc)}>
                  下载
                </Button>
              </Space>
            ))}
        </Space>
      ) : null}

      {loadingDocs && (
        <Spin size="small" style={{ marginLeft: 8 }} />
      )}

      <Modal
        title={preview ? `${preview.docName ?? preview.title}（${preview.version ?? 'v?'}）` : '文档内容'}
        open={!!preview}
        onCancel={() => setPreview(undefined)}
        footer={
          preview ? (
            <Space>
              <Button icon={<DownloadOutlined />} onClick={() => preview && downloadDoc(preview)}>
                下载
              </Button>
              <Button type="primary" onClick={() => setPreview(undefined)}>
                关闭
              </Button>
            </Space>
          ) : null
        }
        width={760}
      >
        {preview && (
          <Space direction="vertical" size={4} style={{ display: 'flex' }}>
            <Typography.Text type="secondary">
              类型：{preview.docType ?? 'default'} ｜ 来源：{CONTENT_TYPE_META[preview.contentType]?.label} ｜
              上传时间：{fmtLocalTime(preview.uploadedAt)}
            </Typography.Text>
            <FileTextOutlined style={{ display: 'none' }} />
            <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>
              {preview.content}
            </pre>
          </Space>
        )}
      </Modal>
    </Space>
  );
}
