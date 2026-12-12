import { useCallback, useEffect, useState } from 'react';
import { App, Button, Form, Input, Modal, Select, Space as AntSpace, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  addMembership, archiveSpace, createSpace, getMemberships, getSpaces,
  removeMembership, updateSpace, type Membership, type Space, type User,
} from '@/services/identity';
import { getUsers as getOrgUsers } from '@/services/org';
import { getErrorMessage } from '@/utils/error';
import { loadCurrentUser } from '@/utils/auth';

const TYPE_LABEL: Record<Space['type'], string> = {
  org: '实体组织', project: '项目', virtual: '虚拟组织',
};
const ROLE_LABEL: Record<Membership['role'], string> = {
  owner: '负责人', manager: '管理者', member: '成员', approver: '审批人',
};
const SOURCE_LABEL: Record<Membership['source'], string> = {
  hr_sync: 'HR 同步', appointment: '任命', committee: '委员会',
};

/** 协作空间管理：三类 space 共用；成员管理（加人/移出）与改名/归档。 */
export default function Spaces() {
  const { message } = App.useApp();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [members, setMembers] = useState<Membership[]>([]);
  const [loading, setLoading] = useState(false);
  const [form] = Form.useForm();
  const [createOpen, setCreateOpen] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [spaceList, memberList, userList] = await Promise.all([
        getSpaces(), getMemberships(), getOrgUsers(),
      ]);
      setSpaces(spaceList);
      setMembers(memberList);
      setUsers(userList as unknown as User[]);
      const cur = await loadCurrentUser();
      setIsAdmin(cur?.isGlobalAdmin === true);
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => { void load(); }, [load]);

  const reloadMembers = useCallback(async () => {
    setMembers(await getMemberships());
  }, []);

  const handleCreate = useCallback(async () => {
    try {
      const values = await form.validateFields();
      await createSpace(values);
      message.success('space 已创建');
      setCreateOpen(false);
      form.resetFields();
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [form, load, message]);

  const handleRename = useCallback(async (space: Space) => {
    let name: string | undefined;
    Modal.confirm({
      title: `重命名「${space.name}」`,
      content: (
        <Input defaultValue={space.name} onChange={(e) => { name = e.target.value; }} />
      ),
      onOk: async () => {
        if (name === undefined || name.trim() === '') return;
        await updateSpace(space.id, { name: name.trim() });
        message.success('已更新（仅改 space 本体，引用不变）');
        await load();
      },
    });
  }, [load, message]);

  const handleArchive = useCallback(async (space: Space) => {
    try {
      await archiveSpace(space.id);
      message.success('已归档（只读保留，不删除）');
      await load();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [load, message]);

  const handleAddMember = useCallback(async (space: Space) => {
    let userId: string | undefined;
    let role: Membership['role'] = 'member';
    let expiresAt: string | undefined;
    Modal.confirm({
      title: `加入「${space.name}」`,
      content: (
        <AntSpace direction="vertical" style={{ width: '100%' }}>
          <Select
            style={{ width: '100%' }}
            placeholder="选择用户"
            options={users.map((u) => ({ label: u.name, value: u.id }))}
            onChange={(v) => { userId = v; }}
          />
          <Select
            style={{ width: '100%' }}
            value={role}
            options={[
              { label: '成员', value: 'member' },
              { label: '审批人', value: 'approver' },
              { label: '管理者', value: 'manager' },
            ]}
            onChange={(v) => { role = v; }}
          />
          <Input placeholder="有效期（ISO 日期，留空=长期）" onChange={(e) => { expiresAt = e.target.value || undefined; }} />
        </AntSpace>
      ),
      onOk: async () => {
        if (userId === undefined) { message.warning('请选择用户'); return; }
        await addMembership({
          userId, spaceId: space.id, role,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
        message.success('已加入（服务端已校验授权委托）');
        await reloadMembers();
      },
    });
  }, [users, reloadMembers, message]);

  const handleRemoveMember = useCallback(async (m: Membership) => {
    try {
      await removeMembership(m.id);
      message.success('已移出');
      await reloadMembers();
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  }, [reloadMembers, message]);

  const columns: ColumnsType<Space> = [
    { title: '名称', dataIndex: 'name', key: 'name' },
    {
      title: '类型', dataIndex: 'type', key: 'type', width: 110,
      render: (t: Space['type']) => <Tag>{TYPE_LABEL[t] ?? t}</Tag>,
    },
    {
      title: '状态', dataIndex: 'status', key: 'status', width: 100,
      render: (s: Space['status']) => (
        <Tag color={s === 'active' ? 'green' : 'default'}>{s === 'active' ? '启用' : '归档'}</Tag>
      ),
    },
    {
      title: '成员数', key: 'count', width: 90,
      render: (_, s) => members.filter((m) => m.spaceId === s.id).length,
    },
    {
      title: '操作', key: 'ops', width: 300,
      render: (_, s) => (
        <AntSpace size="small">
          <Button size="small" onClick={() => void handleRename(s)}>改名</Button>
          <Button size="small" onClick={() => void handleAddMember(s)}>加人</Button>
          {isAdmin && s.status === 'active' && (
            <Button size="small" danger onClick={() => void handleArchive(s)}>归档</Button>
          )}
        </AntSpace>
      ),
    },
  ];

  return (
    <div style={{ padding: 24 }}>
      <Typography.Title level={4}>协作空间</Typography.Title>
      <Typography.Paragraph type="secondary">
        实体组织 / 项目 / 虚拟组织共用一套模型。名称单份存储，改名只改本体一行；所有引用使用不可变 id。
      </Typography.Paragraph>
      <AntSpace style={{ marginBottom: 16 }}>
        <Button type="primary" onClick={() => setCreateOpen(true)}>新建 space</Button>
        <Button onClick={() => void load()}>刷新</Button>
      </AntSpace>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={spaces}
        loading={loading}
        pagination={false}
        expandable={{
          expandedRowRender: (s) => (
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={members.filter((m) => m.spaceId === s.id)}
              columns={[
                { title: '用户 ID', dataIndex: 'userId', key: 'userId' },
                {
                  title: '角色', dataIndex: 'role', key: 'role', width: 100,
                  render: (r: Membership['role']) => ROLE_LABEL[r] ?? r,
                },
                {
                  title: '来源', dataIndex: 'source', key: 'source', width: 110,
                  render: (src: Membership['source']) => (
                    <Tag color={src === 'hr_sync' ? 'blue' : 'default'}>{SOURCE_LABEL[src] ?? src}</Tag>
                  ),
                },
                {
                  title: '操作', key: 'ops', width: 90,
                  render: (_, m: Membership) => (
                    <Button
                      size="small" danger
                      disabled={m.source === 'hr_sync' && !isAdmin}
                      onClick={() => void handleRemoveMember(m)}
                    >移出</Button>
                  ),
                },
              ]}
            />
          ),
        }}
      />

      <Modal
        title="新建 space"
        open={createOpen}
        onOk={() => void handleCreate()}
        onCancel={() => setCreateOpen(false)}
        destroyOnClose
      >
        <Form form={form} layout="vertical">
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="type" label="类型" rules={[{ required: true }]} initialValue="project">
            <Select options={[
              { label: '实体组织', value: 'org' },
              { label: '项目', value: 'project' },
              { label: '虚拟组织', value: 'virtual' },
            ]} />
          </Form.Item>
          <Form.Item name="sourceRef" label="外部 stable id（实体组织同步用，可空）">
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
