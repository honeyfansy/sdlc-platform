import { useMemo, useState } from 'react';
import { App, Button, Modal, Segmented, Space, Spin, Tag, Typography } from 'antd';
import {
  DownloadOutlined,
  EyeOutlined,
} from '@ant-design/icons';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ArtifactRef } from '@/services/typings';
import {
  artifactContentToBlob,
  getArtifactContent,
  type ArtifactContent,
} from '@/services/artifact';
import { getErrorMessage } from '@/utils/error';

/** 文件名/mime 判定产物展示形态。 */
interface ViewKind {
  label: string;
  /** 格式化视图可用：markdown=渲染 / json=格式化 / none=仅原文 */
  format: 'markdown' | 'json' | 'none';
}

function detectKind(fileName: string, mime: string): ViewKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || mime.includes('markdown')) {
    return { label: 'Markdown 渲染', format: 'markdown' };
  }
  if (
    lower.endsWith('.json') ||
    mime.includes('json') ||
    lower.endsWith('.jsonl')
  ) {
    return { label: 'JSON 格式化', format: 'json' };
  }
  return { label: '文本', format: 'none' };
}

/** JSON 字符串 pretty 化；解析失败返回原样 + 标记。 */
function prettyJson(raw: string): { text: string; ok: boolean } {
  try {
    return { text: JSON.stringify(JSON.parse(raw), null, 2), ok: true };
  } catch {
    return { text: raw, ok: false };
  }
}

function isImageMime(mime: string): boolean {
  return mime.startsWith('image/');
}

/**
 * 产物内容 查看/下载 按钮（#3 产物可检查 + 展示格式用户可选）：
 * - 查看弹窗内支持视图切换：Markdown 渲染 / JSON 格式化 / 原文（按文件类型自动判定可选项）；
 * - 图片内联预览；二进制（非文本）仅提示下载；
 * - 下载按原文件名/类型保存。
 */
export default function ArtifactContentButton({
  projectId,
  artifact,
  stageId,
  size = 'small',
}: {
  projectId: string;
  /** 该产物归属阶段（读工作区目录用；缺省取 artifact.stage）。 */
  stageId?: string;
  artifact: ArtifactRef;
  size?: 'small' | 'middle';
}) {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ArtifactContent | null>(null);
  // 视图：'auto' 自动（按类型选渲染/原文）；'raw' 原文
  const [view, setView] = useState<'format' | 'raw'>('format');

  const resolveStageId = stageId ?? artifact.stage;

  const loadContent = async (): Promise<ArtifactContent | null> => {
    try {
      setLoading(true);
      const content = await getArtifactContent(projectId, resolveStageId, artifact.uri);
      if (!content.ok) throw new Error('产物读取失败（ok=false）');
      return content;
    } catch (err) {
      message.error(`读取产物失败：${getErrorMessage(err)}`);
      return null;
    } finally {
      setLoading(false);
    }
  };

  const openView = async () => {
    const content = await loadContent();
    if (content) {
      setData(content);
      setView('format');
      setOpen(true);
    }
  };

  const handleDownload = async () => {
    const content = await loadContent();
    if (!content) return;
    const blob = artifactContentToBlob(content);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = content.fileName || `${artifact.artifactId}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const fileName = data?.fileName ?? `${artifact.artifactId} (${artifact.version})`;
  const mime = data?.mime ?? '';
  const isText = data?.encoding === 'text';
  const isImage = !!data && isImageMime(mime);
  const kind = data ? detectKind(data.fileName || '', data.mime || '') : null;
  const jsonView = useMemo(
    () => (data && kind?.format === 'json' ? prettyJson(data.content) : null),
    [data, kind],
  );
  // 视图选项：格式化可用时才给「格式化/渲染」，否则只有原文
  const hasFormatView = !!data && isText && !!kind && kind.format !== 'none';
  const showRaw = view === 'raw' || !hasFormatView;

  return (
    <>
      <Space size={4} wrap>
        <Button size={size} icon={<EyeOutlined />} onClick={() => void openView()} loading={loading}>
          查看
        </Button>
        <Button size={size} icon={<DownloadOutlined />} onClick={() => void handleDownload()}>
          下载
        </Button>
      </Space>

      <Modal
        title={fileName}
        open={open}
        onCancel={() => setOpen(false)}
        footer={
          data ? (
            <Space>
              <Tag>{data.encoding === 'base64' ? '二进制文件' : '文本'}</Tag>
              <Tag>{data.size} B</Tag>
              <Tag>{kind?.label ?? data.mime}</Tag>
              <Button icon={<DownloadOutlined />} onClick={() => void handleDownload()}>
                下载
              </Button>
              <Button type="primary" onClick={() => setOpen(false)}>
                关闭
              </Button>
            </Space>
          ) : null
        }
        width={900}
      >
        {data === null ? (
          <Spin />
        ) : isImage ? (
          <img
            src={URL.createObjectURL(artifactContentToBlob(data))}
            alt={fileName}
            style={{ maxWidth: '100%' }}
          />
        ) : isText ? (
          <Space direction="vertical" size={8} style={{ display: 'flex' }}>
            {hasFormatView && (
              <Segmented
                size="small"
                value={view}
                onChange={(v) => setView(v as 'format' | 'raw')}
                options={[
                  { label: kind!.label, value: 'format' },
                  { label: '原文', value: 'raw' },
                ]}
              />
            )}
            {view === 'format' && kind?.format === 'markdown' ? (
              <div
                className="dlc-markdown"
                style={{
                  maxHeight: '62vh',
                  overflow: 'auto',
                  border: '1px solid #f0f0f0',
                  borderRadius: 6,
                  padding: '4px 16px',
                  background: '#fafafa',
                }}
              >
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{data.content}</ReactMarkdown>
              </div>
            ) : view === 'format' && kind?.format === 'json' && jsonView ? (
              jsonView.ok ? (
                <pre
                  style={{
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    margin: 0,
                    maxHeight: '62vh',
                    overflow: 'auto',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}
                >
                  {jsonView.text}
                </pre>
              ) : (
                <Typography.Text type="warning">JSON 解析失败，已按原文展示。</Typography.Text>
              )
            ) : (
              <pre
                style={{
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  margin: 0,
                  maxHeight: '62vh',
                  overflow: 'auto',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: 12,
                  lineHeight: 1.5,
                }}
              >
                {data.content}
              </pre>
            )}
          </Space>
        ) : (
          <Typography.Paragraph type="secondary">
            该产物为二进制/非文本格式（{mime || '未知类型'}，{data.size} B），请使用「下载」查看。
          </Typography.Paragraph>
        )}
      </Modal>
    </>
  );
}
