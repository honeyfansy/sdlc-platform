import { Card, Typography } from 'antd';

/**
 * 审批台：人工把关（Human-in-the-Loop）。
 * 待后端 @dlc/api 就绪后，接入审批/重跑命令信封（approve / reject / request-changes / retry-stage）。
 */
export default function Approvals() {
  return (
    <Card title="审批台">
      <Typography.Text type="secondary">
        审批台页面占位 — 后端 API 就绪后展示待人工把关的 Gate 决策与审批操作。
      </Typography.Text>
    </Card>
  );
}
