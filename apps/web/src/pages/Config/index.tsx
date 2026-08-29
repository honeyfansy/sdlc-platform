import { Alert, Card, Empty, List, Typography } from 'antd';
import { DLC_API_BASE } from '@/utils/request';

/**
 * 配置台：流程模板（FlowTemplate，F-1000 数据驱动流程编排）。
 *
 * 注意：配置管理 HTTP API（ConfigService mergeAndLock/validate/publish，F-1004/F-1005）
 * 尚未在 @dlc/api 暴露路由 —— 本页为占位说明，**不调用任何不存在的路由**。
 * 待后端配置 API 就绪后，接入模板增删改查与状态流转（draft / in-review / active / superseded）。
 */
export default function Config() {
  return (
    <Card title="配置台">
      <Alert
        type="info"
        showIcon
        message="待后端配置 API 就绪"
        description={
          <>
            配置管理 HTTP API 尚未在 @dlc/api 暴露（当前仅提供
            health / pipeline / running / start / decisions / retry / artifacts
            共 7 类路由）。ConfigService 的能力（三层合并、F-1005 校验、F-1004
            版本化发布）属于编排层内部接缝，前端暂不可调用。
          </>
        }
        style={{ marginBottom: 16 }}
      />
      <Typography.Paragraph type="secondary">
        后端控制面地址：{DLC_API_BASE}（构建期环境变量 DLC_API_BASE 注入）
      </Typography.Paragraph>
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="流程模板配置能力待接入"
      >
        <List
          size="small"
          bordered
          header="规划中的能力（FlowTemplate CRUD）"
          style={{ maxWidth: 520, margin: '0 auto', textAlign: 'left' }}
          dataSource={[
            '模板草稿 / 评审 / 发布 / 取代（draft → in-review → active → superseded）',
            'DAG 依赖与 optional 阶段配置（F-1000）',
            '门禁只严不松合并（F-1002）与提示词就近覆盖（F-1003）',
            '模板合法性校验（F-1005：无环 / 依赖合法 / 阶段齐备）',
          ]}
          renderItem={(item) => <List.Item>{item}</List.Item>}
        />
      </Empty>
    </Card>
  );
}
