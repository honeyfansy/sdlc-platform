import { Card, Typography } from 'antd';

/**
 * 看板：项目执行总览。
 * 待后端 @dlc/api 就绪后，接入契约#6 Dashboard 数据协议（pipeline.json + .status）。
 */
export default function Dashboard() {
  return (
    <Card title="看板">
      <Typography.Text type="secondary">
        看板页面占位 — 后端 API 就绪后展示项目执行总览（pipeline.json 数据协议）。
      </Typography.Text>
    </Card>
  );
}
