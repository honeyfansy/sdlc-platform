/**
 * GitRefCard —— S2 代码阶段分支引用卡片。
 *
 * develop 等 git 产物阶段不再产出几百个文件 artifact，产物 = GitLab 分支 + commit：
 * 本卡片展示 repo@branch + commit 短 sha，提供：
 *   - 「在 GitLab 查看」外链（优先 gitRef.webUrl，其次由 repo+sha 推导；不可推导仅文本）；
 *   - 复制完整 git 地址/短 sha（navigator.clipboard，非安全上下文回退 execCommand）。
 *
 * 与 ArtifactContentButton（文件查看/下载）职责分离：本组件只处理仓库引用，不做文件代理。
 */
import { useState } from 'react';
import { Button, Space, Tag, Tooltip, Typography, message } from 'antd';
import { BranchesOutlined, CopyOutlined, LinkOutlined } from '@ant-design/icons';
import type { GitRef } from '@/services/typings';
import { deriveCommitUrl, shortSha } from '@/utils/gitRef';

interface GitRefCardProps {
  gitRef: GitRef;
  /** 紧凑模式（列表/表格场景），缺省 default */
  size?: 'small' | 'default';
}

/** 剪贴板写入：优先 Clipboard API，非 https/localhost 回退 textarea+execCommand。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 回退到 execCommand
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export default function GitRefCard({ gitRef, size = 'default' }: GitRefCardProps) {
  const [copying, setCopying] = useState(false);
  const url = deriveCommitUrl(gitRef.repo, gitRef.commitSha, gitRef.webUrl);
  const full = `${gitRef.repo}@${gitRef.branch} (${gitRef.commitSha})`;

  const onCopy = async (text: string, label: string) => {
    setCopying(true);
    try {
      const ok = await copyText(text);
      message[ok ? 'success' : 'error'](ok ? `${label}已复制` : '复制失败，请手动复制');
    } finally {
      setCopying(false);
    }
  };

  return (
    <Space direction="vertical" size={4} style={{ display: 'flex' }}>
      <Space size={6} wrap>
        <BranchesOutlined style={{ color: '#1677ff' }} />
        <Tooltip title={gitRef.repo}>
          <Typography.Text strong style={{ maxWidth: size === 'small' ? 180 : 300 }} ellipsis>
            {gitRef.repo.split('/').pop()}
          </Typography.Text>
        </Tooltip>
        <Tag color="geekblue" style={{ marginRight: 0 }}>
          {gitRef.branch}
        </Tag>
        <Tag style={{ marginRight: 0 }}>{shortSha(gitRef.commitSha)}</Tag>
        <Button
          type="text"
          size="small"
          icon={<CopyOutlined />}
          loading={copying}
          onClick={() => void onCopy(gitRef.commitSha, 'commit SHA')}
        >
          复制 SHA
        </Button>
        <Button
          type="text"
          size="small"
          icon={<CopyOutlined />}
          onClick={() => void onCopy(full, 'git 引用')}
        >
          复制引用
        </Button>
        {url !== undefined && (
          <Button
            type="link"
            size="small"
            icon={<LinkOutlined />}
            href={url}
            target="_blank"
            rel="noreferrer"
          >
            在 GitLab 查看
          </Button>
        )}
      </Space>
      {size !== 'small' && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
          {gitRef.repo}
        </Typography.Text>
      )}
    </Space>
  );
}
