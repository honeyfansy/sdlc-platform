import { Card, Typography } from 'antd';

/**
 * 配置台：流程模板（FlowTemplate，F-1000 数据驱动流程编排）。
 * 待后端 @dlc/api 就绪后，接入模板的增删改查与状态流转（draft / in-review / active / superseded）。
 */
export default function Config() {
  return (
    <Card title="配置台">
      <Typography.Text type="secondary">
        配置台页面占位 — 后端 API 就绪后展示 FlowTemplate 流程模板配置。
      </Typography.Text>
    </Card>
  );
}
