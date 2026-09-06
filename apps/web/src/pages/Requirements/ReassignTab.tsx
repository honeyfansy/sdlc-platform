import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  getRequirement,
  getUsers,
  type Requirement,
  type StageAssignment,
  type TeamMember,
  type User,
} from '@/services/org';
import { canReassign } from '@/utils/permission';
import { getErrorMessage } from '@/utils/error';
import { userLabel } from '@/utils/users';
import { stageLabel } from '@/utils/stages';
import ReassignModal from './ReassignModal';

const TERMINAL_LIFECYCLES: Requirement['lifecycle'][] = ['done', 'cancelled', 'archived'];

/** 打开中的换人弹窗上下文。 */
interface ReassignTarget {
  stageId: string;
  kind: 'owner' | 'approver';
  currentIds: string[];
}

/**
 * 需求详情「人员分工」Tab（Task 6）：
 *   - 挂载时 getRequirement(id) 拉含 stageAssignments 的最新数据（需求列表不含该字段）；
 *   - 需求负责人行（只读）+ 阶段表（阶段/当前负责人/当前审批人/换负责人/换审批人）；
 *   - canReassign 为 false 或 lifecycle 终态时禁用换人按钮；
 *   - 换人成功后刷新本 Tab 数据 + 回调刷新列表与审批 pending。
 */
interface ReassignTabProps {
  requirementId: string;
  currentUser: User | null;
  teamMembers: TeamMember[];
  users: User[];
  onReassigned: () => void;
}

export default function ReassignTab({
  requirementId,
  currentUser,
  teamMembers,
  users,
  onReassigned,
}: ReassignTabProps) {
  const [req, setReq] = useState<Requirement>();
  const [candidates, setCandidates] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);
  const [modal, setModal] = useState<ReassignTarget>();

  // 拉含 stageAssignments 的最新需求数据（不能复用需求列表项）
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getRequirement(requirementId)
      .then((fresh) => {
        if (!cancelled) setReq(fresh);
      })
      .catch(() => {
        if (!cancelled) setReq(undefined);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [requirementId]);

  // 新人候选 = 团队成员（getUsers(teamId)）；无团队则全部用户
  useEffect(() => {
    const teamId = req?.teamId;
    if (!teamId) {
      setCandidates(users);
      return;
    }
    let cancelled = false;
    getUsers(teamId)
      .then((list) => {
        if (!cancelled) setCandidates(list);
      })
      .catch(() => {
        if (!cancelled) setCandidates(users);
      });
    return () => {
      cancelled = true;
    };
  }, [req?.teamId, users]);

  const nameOf = useCallback(
    (id: string): string => {
      const u = users.find((x) => x.id === id) ?? candidates.find((x) => x.id === id);
      return u ? userLabel(u, users) : `未知用户（${id.slice(0, 8)}…）`;
    },
    [users, candidates],
  );

  const terminal = req ? TERMINAL_LIFECYCLES.includes(req.lifecycle) : false;
  const allowed = req ? canReassign(req, currentUser, teamMembers) : false;
  const canChange = allowed && !terminal;

  const candidateIds = useMemo(() => candidates.map((u) => u.id), [candidates]);

  const reload = useCallback(async () => {
    try {
      setReq(await getRequirement(requirementId));
    } catch (err) {
      // 失败保留旧数据，不额外打断
      // eslint-disable-next-line no-console
      console.warn('[ReassignTab] 刷新需求失败:', getErrorMessage(err));
    }
  }, [requirementId]);

  const handleReassigned = useCallback(() => {
    setModal(undefined);
    onReassigned();
    void reload();
  }, [onReassigned, reload]);

  const renderIds = (ids: string[]) => {
    if (ids.length === 0) return <Typography.Text type="secondary">-</Typography.Text>;
    return (
      <Space size={4} wrap>
        {ids.map((id) => {
          const u = users.find((x) => x.id === id);
          const resigned = u !== undefined && u.status !== 'active';
          return (
            <Tag key={id} color={resigned ? 'default' : 'blue'}>
              {nameOf(id)}
              {resigned ? '（已离职）' : ''}
            </Tag>
          );
        })}
      </Space>
    );
  };

  const stageAssignments = req?.stageAssignments ?? [];

  const columns: ColumnsType<StageAssignment> = [
    { title: '阶段', dataIndex: 'stageId', width: 130, render: (v: string) => stageLabel(v) },
    { title: '当前负责人', dataIndex: 'ownerIds', render: (v: string[]) => renderIds(v) },
    { title: '当前审批人', dataIndex: 'approverIds', render: (v: string[]) => renderIds(v) },
    {
      title: '操作',
      key: 'action',
      width: 200,
      render: (_, row) => (
        <Space size={4}>
          <Button
            size="small"
            disabled={!canChange || row.ownerIds.length === 0}
            onClick={() => setModal({ stageId: row.stageId, kind: 'owner', currentIds: row.ownerIds })}
          >
            换负责人
          </Button>
          <Button
            size="small"
            disabled={!canChange || row.approverIds.length === 0}
            onClick={() =>
              setModal({ stageId: row.stageId, kind: 'approver', currentIds: row.approverIds })
            }
          >
            换审批人
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size="middle" style={{ display: 'flex' }}>
      {terminal ? (
        <Alert type="warning" showIcon message="需求已到终态，不可换人" />
      ) : !allowed ? (
        <Alert
          type="info"
          showIcon
          message="仅需求负责人 / 团队负责人 / 全局管理员可换人，当前账号无权操作"
        />
      ) : null}

      <Card size="small" title="需求负责人">
        <Typography.Text>{req ? nameOf(req.ownerId) : '…'}</Typography.Text>
      </Card>

      <Card size="small" title="阶段分工">
        <Table<StageAssignment>
          rowKey="stageId"
          size="small"
          loading={loading}
          columns={columns}
          dataSource={stageAssignments}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          locale={{ emptyText: '暂无阶段分工数据' }}
        />
      </Card>

      {modal && req && (
        <ReassignModal
          open={!!modal}
          requirementId={req.id}
          stageId={modal.stageId}
          stageName={stageLabel(modal.stageId)}
          kind={modal.kind}
          currentIds={modal.currentIds}
          candidateIds={candidateIds}
          users={users}
          onClose={() => setModal(undefined)}
          onSuccess={handleReassigned}
        />
      )}
    </Space>
  );
}
