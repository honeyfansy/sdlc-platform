import { Tag } from 'antd';
import type { StageStatus } from '@/services/typings';
import { STAGE_STATUS_META } from '@/utils/statusMeta';

/**
 * 阶段状态 Tag（配色统一来自 utils/statusMeta）：
 * blocked/failed 标红，needs-review 标橙。
 */
export default function StageStatusTag({
  status,
}: {
  status: StageStatus;
}) {
  const meta = STAGE_STATUS_META[status] ?? STAGE_STATUS_META.pending;
  return <Tag color={meta.tagColor}>{meta.label}</Tag>;
}
