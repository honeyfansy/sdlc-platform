import { useEffect, useState } from 'react';
import { App, Form, Input, Modal, Select, Space, Tag, Typography } from 'antd';
import { reassignRequirement, type User } from '@/services/org';
import { getErrorMessage } from '@/utils/error';
import { userLabel } from '@/utils/users';

/**
 * 单点换人弹窗（Task 6）：
 *   - 旧人单选（当前名单，离职者灰显 + 「已离职」Tag）；
 *   - 新人单选（候选人 = 团队成员，离职者 disabled）；
 *   - reason 必填，提交调 reassignRequirement（后端 403/409/422 兜底）。
 */
interface ReassignModalProps {
  open: boolean;
  requirementId: string;
  stageId: string;
  /** 阶段全称（用于标题展示） */
  stageName: string;
  kind: 'owner' | 'approver';
  /** 当前名单（ownerIds 或 approverIds）——旧人候选 */
  currentIds: string[];
  /** 新人候选（团队成员；无团队 = 全部用户） */
  candidateIds: string[];
  /** 全部用户（姓名 / 离职态解析） */
  users: User[];
  onClose: () => void;
  /** 换人成功回调（刷新数据） */
  onSuccess: () => void;
}

export default function ReassignModal({
  open,
  requirementId,
  stageId,
  stageName,
  kind,
  currentIds,
  candidateIds,
  users,
  onClose,
  onSuccess,
}: ReassignModalProps) {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);

  const nameOf = (id: string): string => {
    const u = users.find((x) => x.id === id);
    return u ? userLabel(u, users) : `未知用户（${id.slice(0, 8)}…）`;
  };
  const resigned = (id: string): boolean => {
    const u = users.find((x) => x.id === id);
    return u !== undefined && u.status !== 'active';
  };

  const oldOptions = currentIds.map((id) => ({
    value: id,
    label: (
      <Space size={4}>
        <Typography.Text type={resigned(id) ? 'secondary' : undefined}>{nameOf(id)}</Typography.Text>
        {resigned(id) && <Tag color="default">已离职</Tag>}
      </Space>
    ),
  }));

  const newOptions = candidateIds
    .filter((id) => !currentIds.includes(id))
    .map((id) => ({ value: id, label: nameOf(id), disabled: resigned(id) }));

  useEffect(() => {
    if (open) {
      form.resetFields();
      // 仅一人时直接预选旧人；多人需用户确认要被替换的那个。
      if (currentIds.length === 1) form.setFieldValue('fromUserId', currentIds[0]);
    }
  }, [open, currentIds, form]);

  const handleOk = async () => {
    let values: Record<string, unknown>;
    try {
      values = (await form.validateFields()) as Record<string, unknown>;
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    setSubmitting(true);
    try {
      await reassignRequirement(requirementId, {
        stageId,
        target: kind,
        fromUserId: String(values.fromUserId),
        toUserId: String(values.toUserId),
        reason: String(values.reason),
      });
      message.success('已换人');
      onSuccess();
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const kindLabel = kind === 'owner' ? '负责人' : '审批人';

  return (
    <Modal
      title={`换${kindLabel} — ${stageName}`}
      open={open}
      onOk={() => void handleOk()}
      onCancel={onClose}
      confirmLoading={submitting}
      okText="确认换人"
      cancelText="取消"
      width={520}
    >
      <Form form={form} layout="vertical">
        <Form.Item
          name="fromUserId"
          label={`原${kindLabel}（单选，要被替换）`}
          rules={[{ required: true, message: '请选择要被替换的人' }]}
        >
          <Select placeholder="选择要被替换的人" options={oldOptions} />
        </Form.Item>
        <Form.Item
          name="toUserId"
          label={`新${kindLabel}（单选，接替者）`}
          rules={[{ required: true, message: '请选择接替者' }]}
        >
          <Select
            placeholder="选择接替者"
            showSearch
            optionFilterProp="label"
            filterOption={(input, option) =>
              ((option?.label ?? '') as string).toLowerCase().includes(input.toLowerCase())
            }
            options={newOptions}
          />
        </Form.Item>
        <Form.Item
          name="reason"
          label="换人原因"
          rules={[{ required: true, message: '请填写换人原因' }]}
        >
          <Input.TextArea rows={3} placeholder="说明为什么换人（用于审计）" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
