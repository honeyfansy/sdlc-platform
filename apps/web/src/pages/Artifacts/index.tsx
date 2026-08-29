import { useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import type {
  ArtifactPutInput,
  ArtifactRef,
  ArtifactResolveResult,
} from '@/services/typings';
import { getArtifact, putArtifact, sha256Hex } from '@/services/artifact';
import { getErrorMessage } from '@/utils/error';

const ARTIFACT_TYPES: { value: ArtifactRef['type']; label: string }[] = [
  { value: 'req-doc', label: 'req-doc（需求文档）' },
  { value: 'arch-doc', label: 'arch-doc（架构文档）' },
  { value: 'code', label: 'code（代码）' },
  { value: 'test-case', label: 'test-case（测试用例）' },
  { value: 'test-strategy', label: 'test-strategy（测试策略）' },
  { value: 'doc', label: 'doc（文档）' },
];

interface PutFormValues {
  artifactId: string;
  type: ArtifactRef['type'];
  stage: string;
  version: string;
  uri: string;
  producedBy?: string;
  checksum?: string;
  contractVersion: string;
  basedOn: string;
  content: string;
}

/**
 * 产物库：按 artifactId 查询（GET /api/v1/artifacts/:id）+ 写入（POST /api/v1/artifacts）。
 * POST body = ArtifactPutInput { ref, content }；checksum 留空自动按 content 计算 SHA-256。
 */
export default function Artifacts() {
  const { message } = App.useApp();
  const [form] = Form.useForm<PutFormValues>();

  const [queryId, setQueryId] = useState('');
  const [queryLoading, setQueryLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [queryResult, setQueryResult] = useState<ArtifactResolveResult | null>(
    null,
  );

  const [putLoading, setPutLoading] = useState(false);
  const [putError, setPutError] = useState<string | null>(null);
  const [lastPut, setLastPut] = useState<ArtifactRef | null>(null);

  const handleQuery = async () => {
    const id = queryId.trim();
    if (!id) {
      setQueryError('请输入 artifactId');
      return;
    }
    setQueryLoading(true);
    setQueryError(null);
    setQueryResult(null);
    try {
      const result = await getArtifact(id);
      setQueryResult(result);
    } catch (err) {
      setQueryError(getErrorMessage(err));
    } finally {
      setQueryLoading(false);
    }
  };

  const handlePut = async (values: PutFormValues) => {
    setPutLoading(true);
    setPutError(null);
    try {
      let basedOn: Record<string, string> = {};
      const basedOnRaw = (values.basedOn ?? '').trim();
      if (basedOnRaw) {
        try {
          const parsed: unknown = JSON.parse(basedOnRaw);
          if (
            typeof parsed !== 'object' ||
            parsed === null ||
            Array.isArray(parsed)
          ) {
            throw new Error('based_on 需为 JSON 对象，如 {"req": "v1.2"}');
          }
          basedOn = parsed as Record<string, string>;
        } catch (parseErr) {
          setPutError(
            parseErr instanceof Error
              ? `based_on 解析失败：${parseErr.message}`
              : 'based_on 解析失败',
          );
          return;
        }
      }

      // checksum 留空 → 按 content 自动计算（SHA-256；非安全上下文降级 FNV-1a）
      const checksum = values.checksum?.trim() || (await sha256Hex(values.content));
      const now = new Date().toISOString();

      const input: ArtifactPutInput = {
        ref: {
          artifactId: values.artifactId.trim(),
          type: values.type,
          stage: values.stage.trim(),
          version: values.version.trim(),
          uri: values.uri.trim(),
          checksum,
          ...(values.producedBy?.trim() ? { producedBy: values.producedBy.trim() } : {}),
          metaHeader: {
            type: values.type,
            stage: values.stage.trim(),
            generated_at: now,
            contractVersion: values.contractVersion.trim() || '1',
            based_on: basedOn,
          },
        },
        content: values.content,
      };

      const stored = await putArtifact(input);
      setLastPut(stored);
      message.success(`产物已写入：${stored.artifactId}@${stored.version}`);
    } catch (err) {
      setPutError(getErrorMessage(err));
    } finally {
      setPutLoading(false);
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      <Card title="查询产物">
        <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
          <Space wrap>
            <Input.Search
              placeholder="artifactId"
              value={queryId}
              onChange={(e) => setQueryId(e.target.value)}
              onSearch={() => void handleQuery()}
              enterButton="查询"
              allowClear
              loading={queryLoading}
              style={{ width: 320 }}
            />
          </Space>
          {queryError && <Alert type="error" showIcon message={queryError} />}
          {queryResult && (
            <Card size="small" title="查询结果">
              <Descriptions
                size="small"
                column={2}
                items={[
                  {
                    key: 'checksum',
                    label: 'checksum',
                    children: <Tag>{queryResult.checksum}</Tag>,
                  },
                  {
                    key: 'len',
                    label: '内容长度',
                    children: `${queryResult.content.length} 字符`,
                  },
                ]}
              />
              <Typography.Paragraph style={{ marginTop: 8 }} type="secondary">
                内容预览：
              </Typography.Paragraph>
              <pre
                style={{
                  maxHeight: 320,
                  overflow: 'auto',
                  background: '#fafafa',
                  border: '1px solid #f0f0f0',
                  borderRadius: 6,
                  padding: 12,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                }}
              >
                {queryResult.content}
              </pre>
            </Card>
          )}
        </Space>
      </Card>

      <Card title="写入产物（MVP 测试入口）">
        <Form<PutFormValues>
          form={form}
          layout="vertical"
          onFinish={(values) => void handlePut(values)}
          initialValues={{
            version: '1.0.0',
            contractVersion: '1',
            basedOn: '{}',
          }}
        >
          <Space direction="vertical" style={{ width: '100%' }} size={0}>
            <Form.Item
              label="artifactId"
              name="artifactId"
              rules={[{ required: true, message: '请输入 artifactId' }]}
            >
              <Input placeholder="如 arch-demo-req-v1" />
            </Form.Item>
            <Form.Item
              label="类型（type）"
              name="type"
              rules={[{ required: true, message: '请选择产物类型' }]}
            >
              <Select options={ARTIFACT_TYPES} placeholder="选择产物类型" />
            </Form.Item>
            <Space size="middle" align="start" wrap>
              <Form.Item
                label="阶段（stage）"
                name="stage"
                style={{ minWidth: 220 }}
                rules={[{ required: true, message: '请输入阶段' }]}
              >
                <Input placeholder="如 arch" />
              </Form.Item>
              <Form.Item
                label="版本（version）"
                name="version"
                style={{ minWidth: 160 }}
                rules={[{ required: true, message: '请输入版本' }]}
              >
                <Input placeholder="1.0.0" />
              </Form.Item>
              <Form.Item
                label="URI"
                name="uri"
                style={{ minWidth: 260 }}
                rules={[{ required: true, message: '请输入 uri' }]}
              >
                <Input placeholder="如 artifacts/arch/arch-demo-v1.md" />
              </Form.Item>
            </Space>
            <Space size="middle" align="start" wrap>
              <Form.Item
                label="producedBy（可选）"
                name="producedBy"
                style={{ minWidth: 220 }}
              >
                <Input placeholder="如 sk-02-architecture" />
              </Form.Item>
              <Form.Item
                label="checksum（可选，留空按内容自动计算）"
                name="checksum"
                style={{ minWidth: 320 }}
              >
                <Input placeholder="留空自动计算 SHA-256" />
              </Form.Item>
              <Form.Item
                label="contractVersion"
                name="contractVersion"
                style={{ minWidth: 160 }}
              >
                <Input placeholder="1" />
              </Form.Item>
            </Space>
            <Form.Item
              label="based_on（JSON 对象，血缘）"
              name="basedOn"
              style={{ maxWidth: 480 }}
              rules={[
                {
                  validator: async (_, value: string | undefined) => {
                    const raw = (value ?? '').trim();
                    if (!raw) return;
                    try {
                      const parsed: unknown = JSON.parse(raw);
                      if (
                        typeof parsed !== 'object' ||
                        parsed === null ||
                        Array.isArray(parsed)
                      ) {
                        throw new Error();
                      }
                    } catch {
                      throw new Error('需为合法 JSON 对象，如 {"req": "v1.2"}');
                    }
                  },
                },
              ]}
            >
              <Input.TextArea rows={2} placeholder='{"req": "v1.2"}' />
            </Form.Item>
            <Form.Item
              label="内容（content）"
              name="content"
              rules={[{ required: true, message: '请输入内容' }]}
            >
              <Input.TextArea rows={6} placeholder="产物内容…" />
            </Form.Item>
            <Form.Item>
              <Button type="primary" htmlType="submit" loading={putLoading}>
                写入产物
              </Button>
            </Form.Item>
          </Space>
        </Form>
        {putError && <Alert type="error" showIcon message={putError} />}
        {lastPut && (
          <Alert
            type="success"
            showIcon
            style={{ marginTop: 12 }}
            message="写入成功（后端返回的 ArtifactRef）"
            description={
              <Descriptions
                size="small"
                column={2}
                items={[
                  {
                    key: 'artifactId',
                    label: 'artifactId',
                    children: lastPut.artifactId,
                  },
                  {
                    key: 'version',
                    label: 'version',
                    children: lastPut.version,
                  },
                  { key: 'type', label: 'type', children: lastPut.type },
                  { key: 'stage', label: 'stage', children: lastPut.stage },
                  { key: 'checksum', label: 'checksum', children: lastPut.checksum },
                  { key: 'uri', label: 'uri', children: lastPut.uri },
                ]}
              />
            }
          />
        )}
      </Card>
    </Space>
  );
}
