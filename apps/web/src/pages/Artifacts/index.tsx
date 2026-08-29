import { Card, Typography } from 'antd';

/**
 * 产物库：SDLC 各阶段产物（ArtifactRef，契约#2 Claim Check）。
 * 待后端 @dlc/api 就绪后，接入产物列表/元信息（type / stage / generated_at 元信息头）。
 */
export default function Artifacts() {
  return (
    <Card title="产物库">
      <Typography.Text type="secondary">
        产物库页面占位 — 后端 API 就绪后展示各阶段产物清单与元信息。
      </Typography.Text>
    </Card>
  );
}
