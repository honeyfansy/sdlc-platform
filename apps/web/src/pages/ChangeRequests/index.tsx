import { useCallback, useEffect, useState } from 'react';
import { App, Button, Input, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  confirmChangeRequest, getChangeRequests, rejectChangeRequest, type ChangeRequest,
} from '@/services/identity';
import { getSpaces } from '@/services/identity';
import { getErrorMessage } from '@/utils/error';

const KIND_LABEL: Record<ChangeRequest['kind'], string> = {
  merge: '合并', split: '拆分', ambiguous: '待判定',
};
const STATUS_LABEL: Record<ChangeRequest['status'], string> = {
  pending: '待确认', confirmed: '已确认', rejected: '已驳回', applied: '已执行',
};

/**
 * 变更单确认页。
 * 重要：页面只做展示与归属确认，不参与判断逻辑（判断全在后台连接器）。
 * 系统不猜"合并还是拆分"——人只需回答：消失 space 下的数据归到哪个 space。
 */
export default function ChangeRequests() {
  const { message } = App.useApp();
  const [items, setItems] = useState<ChangeRequest[]>([]);
  const [spaceNames, setSpaceNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [list, spaces] = await Promise.all([getChangeRequests(), getSpaces()]);
      setItems(list);
      setSpaceNames(Object.fromEntries(spaces.map((s) => [s.id, s.name])));
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);
  useEffect(() => { void load(); }, [load]);

  const handleConfirm = useCallback(async (cr: ChangeRequest) => {
    const target = targets[cr.id];
    if (target === undefined || target === '') {
      message.warning('请先选择数据归属的 space');
      return;
    }
    try {
      await confirmChangeRequest(cr.id, {
        targetSpaceId: target,
        ...(notes[cr.id] !== undefined && notes[cr.id] !== '' ? { note: notes[cr.id] } : {}),
      });
      message.success('已确认，后台将执行数据迁移与旧 space 归档');
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [targets, notes, load, message]);

  const handleReject = useCallback(async (cr: ChangeRequest) => {
    try {
      await rejectChangeRequest(cr.id);
      message.success('已驳回');
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [load, message]);

  const columns: ColumnsType<ChangeRequest> = [
    {
      title: '类型', dataIndex: 'kind', key: 'kind', width: 100,
      render: (k: ChangeRequest['kind']) => <Tag color="orange">{KIND_LABEL[k] ?? k}</Tag>,
    },
    {
      title: '来源', dataIndex: 'provider', key: 'provider', width: 110,
    },
    {
      title: '消失的空间', dataIndex: 'disappearedSpaceIds', key: 'disappeared',
      render: (ids: string[]) => ids.map((id) => spaceNames[id] ?? id).join('、'),
    },
    {
      title: '受影响数据', dataIndex: 'affectedData', key: 'affected', width: 100,
      render: (data: ChangeRequest['affectedData']) => `${data?.length ?? 0} 条`,
    },
    {
      title: '状态', dataIndex: 'status', key: 'status', width: 100,
      render: (s: ChangeRequest['status']) => (
        <Tag color={s === 'pending' ? 'blue' : s === 'confirmed' ? 'green' : 'default'}>{STATUS_LABEL[s]}</Tag>
      ),
    },
    {
      title: '数据归属', key: 'target', width: 340,
      render: (_, cr) => {
        if (cr.status !== 'pending') return cr.resolution?.targetSpaceId !== undefined
          ? (spaceNames[cr.resolution.targetSpaceId] ?? cr.resolution.targetSpaceId) : '—';
        return (
          <Space direction="vertical" size={4} style={{ width: '100%' }}>
            <select
              value={targets[cr.id] ?? ''}
              onChange={(e) => setTargets({ ...targets, [cr.id]: e.target.value })}
              style={{ width: '100%', padding: 4 }}
            >
              <option value="">选择目标 space…</option>
              {Object.entries(spaceNames).map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
            <Input
              size="small"
              placeholder="备注（可选）"
              value={notes[cr.id] ?? ''}
              onChange={(e) => setNotes({ ...notes, [cr.id]: e.target.value })}
            />
          </Space>
        );
      },
    },
    {
      title: '操作', key: 'ops', width: 140,
      render: (_, cr) => cr.status === 'pending' ? (
        <Space size="small">
          <Button size="small" type="primary" onClick={() => void handleConfirm(cr)}>确认</Button>
          <Button size="small" onClick={() => void handleReject(cr)}>驳回</Button>
        </Space>
      ) : '—',
    },
  ];

  return (
    <div style={{ padding: 24 }}>
      <Typography.Title level={4}>组织变更单</Typography.Title>
      <Typography.Paragraph type="secondary">
        连接器只做结构差异检测，不判断业务语义。你只需回答一个问题：消失 space 下的数据归到哪个 space。
        未确认时旧 space 自动归档为只读，不删除、不误授权。
      </Typography.Paragraph>
      <Button style={{ marginBottom: 16 }} onClick={() => void load()}>刷新</Button>
      <Table rowKey="id" columns={columns} dataSource={items} loading={loading} pagination={false} />
    </div>
  );
}
