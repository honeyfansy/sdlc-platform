import { useCallback, useEffect, useState } from 'react';
import {
  App,
  Button,
  Drawer,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  addTeamMember,
  createTeam,
  getTeamMembers,
  getTeams,
  getUsers,
  type Team,
  type TeamMember,
  type User,
} from '@/services/org';

/** 团队管理：团队 CRUD + 成员（支持借调，一个人可属多个团队）。 */
export default function Teams() {
  const { message } = App.useApp();
  const [teams, setTeams] = useState<Team[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [drawerTeam, setDrawerTeam] = useState<Team>();
  const [form] = Form.useForm();
  const [addForm] = Form.useForm();

  const loadTeams = useCallback(async () => {
    try {
      setTeams(await getTeams());
    } catch {
      message.error('加载团队失败');
    }
  }, []);

  useEffect(() => {
    void loadTeams();
    getUsers().then(setUsers).catch(() => setUsers([]));
  }, [loadTeams]);

  const openMembers = async (team: Team) => {
    setDrawerTeam(team);
    try {
      setMembers(await getTeamMembers(team.id));
    } catch {
      setMembers([]);
    }
  };

  const handleCreate = async () => {
    const values = await form.validateFields();
    try {
      await createTeam(values);
      message.success('团队已创建');
      setCreateOpen(false);
      form.resetFields();
      void loadTeams();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddMember = async () => {
    if (!drawerTeam) return;
    const values = await addForm.validateFields();
    try {
      await addTeamMember(drawerTeam.id, values.userId, values.role);
      message.success('成员已添加');
      addForm.resetFields();
      setMembers(await getTeamMembers(drawerTeam.id));
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const columns: ColumnsType<Team> = [
    { title: '编码', dataIndex: 'code', width: 120 },
    { title: '名称', dataIndex: 'name' },
    { title: '描述', dataIndex: 'description', ellipsis: true },
    {
      title: '操作',
      key: 'action',
      width: 120,
      render: (_, team) => (
        <Button size="small" onClick={() => void openMembers(team)}>
          成员
        </Button>
      ),
    },
  ];

  const memberColumns: ColumnsType<TeamMember> = [
    { title: '成员', dataIndex: 'userId', render: (_, m) => m.user?.name ?? m.userId },
    {
      title: '角色',
      dataIndex: 'role',
      width: 100,
      render: (v: TeamMember['role']) =>
        v === 'lead' ? <Tag color="blue">团队负责人</Tag> : <Tag>成员</Tag>,
    },
  ];

  return (
    <Card title="团队管理">
      <Button type="primary" style={{ marginBottom: 16 }} onClick={() => setCreateOpen(true)}>
        创建团队
      </Button>
      <Table rowKey="id" columns={columns} dataSource={teams} pagination={false} />

      <Modal
        title="创建团队"
        open={createOpen}
        onOk={() => void handleCreate()}
        onCancel={() => setCreateOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="code" label="编码" rules={[{ required: true }]}>
            <Input placeholder="如 flight / hotel" />
          </Form.Item>
          <Form.Item name="name" label="名称" rules={[{ required: true }]}>
            <Input placeholder="如 机票团队" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={2} />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={drawerTeam ? `成员 — ${drawerTeam.name}` : '成员'}
        open={!!drawerTeam}
        onClose={() => setDrawerTeam(undefined)}
        width={480}
      >
        <Space.Compact style={{ width: '100%', marginBottom: 16 }}>
          <Form form={addForm} layout="inline" style={{ width: '100%' }}>
            <Form.Item name="userId" rules={[{ required: true, message: '选人' }]}>
              <Select
                style={{ width: 200 }}
                placeholder="选用户"
                options={users.map((u) => ({ label: u.name, value: u.id }))}
                showSearch
                optionFilterProp="label"
              />
            </Form.Item>
            <Form.Item name="role" initialValue="member">
              <Select
                style={{ width: 120 }}
                options={[
                  { label: '成员', value: 'member' },
                  { label: '负责人', value: 'lead' },
                ]}
              />
            </Form.Item>
            <Button type="primary" onClick={() => void handleAddMember()}>
              添加
            </Button>
          </Form>
        </Space.Compact>
        <Table rowKey="id" size="small" columns={memberColumns} dataSource={members} pagination={false} />
      </Drawer>
    </Card>
  );
}
