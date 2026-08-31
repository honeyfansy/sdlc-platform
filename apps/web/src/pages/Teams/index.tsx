import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Drawer,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { SyncOutlined, UserAddOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import {
  addTeamMember,
  createTeam,
  getTeamMembers,
  getTeams,
  getTeamTree,
  getTemplates,
  getUsers,
  register,
  syncDingtalkUsers,
  type RequirementTemplate,
  type Team,
  type TeamMember,
  type TeamNode,
  type User,
} from '@/services/org';
import { getErrorMessage, getHttpStatus } from '@/utils/error';

/** 团队挂载模板的展示解析：自己挂的 > 父团队（一级）挂的 > 默认。 */
function resolveTeamTemplateRef(team: Team, parent?: Team): string {
  if (team.templateRefId) return `${team.templateRefId}@${team.templateRefVersion ?? '?'}`;
  if (parent?.templateRefId) return `继承 ${parent.templateRefId}@${parent.templateRefVersion ?? '?'}`;
  return '默认 (dlc/default-flow@v1.0.0)';
}

/** 团队管理：多层级（最多两级：一级团队 → 二级小团队）+ 模板挂载 + 成员（支持借调）。 */
export default function Teams() {
  const { message } = App.useApp();
  const [tree, setTree] = useState<TeamNode[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [templates, setTemplates] = useState<RequirementTemplate[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  /** 创建子团队时预填的上级团队 id（空 = 创建一级团队） */
  const [createParentId, setCreateParentId] = useState<string>();
  const [drawerTeam, setDrawerTeam] = useState<Team>();
  const [form] = Form.useForm();
  const [addForm] = Form.useForm();
  /** 手动添加用户（register 入口，A2） */
  const [regForm] = Form.useForm<{ username: string; password: string; name?: string }>();
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const loadTeams = useCallback(async () => {
    try {
      const [flat, t] = await Promise.all([getTeams(), getTeamTree()]);
      setTeams(flat);
      setTree(t);
    } catch {
      message.error('加载团队失败');
    }
  }, []);

  const loadUsers = useCallback(async () => {
    try {
      setUsers(await getUsers());
    } catch {
      setUsers([]);
    }
  }, []);

  useEffect(() => {
    void loadTeams();
    void loadUsers();
    getTemplates().then(setTemplates).catch(() => setTemplates([]));
  }, [loadTeams, loadUsers]);

  /** 一级团队（可作为上级/挂载默认模板的目标） */
  const rootTeams = useMemo(() => teams.filter((t) => !t.parentId), [teams]);
  const teamById = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);

  const openMembers = async (team: Team) => {
    setDrawerTeam(team);
    try {
      setMembers(await getTeamMembers(team.id));
    } catch {
      setMembers([]);
    }
  };

  /** 打开创建弹窗：presetParent 非空 = 新建子团队（上级固定） */
  const openCreate = (presetParent?: string) => {
    setCreateParentId(presetParent);
    form.resetFields();
    if (presetParent) form.setFieldValue('parentId', presetParent);
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    const values = await form.validateFields();
    try {
      const tpl = templates.find((t) => t.id === values.templateId);
      await createTeam({
        code: values.code,
        name: values.name,
        ...(values.description?.trim() ? { description: values.description.trim() } : {}),
        ...(values.parentId ? { parentId: values.parentId } : {}),
        ...(tpl ? { templateCode: tpl.code } : {}),
      });
      message.success(values.parentId ? '子团队已创建' : '团队已创建');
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

  /**
   * 同步钉钉用户（A2）：POST /api/v1/auth/dingtalk/sync（幂等 upsert，返回新建统计）；
   * 未配置 DINGTALK_* → 503，单独提示配置缺失。
   */
  const handleDingtalkSync = async () => {
    setSyncing(true);
    try {
      const stats = await syncDingtalkUsers();
      message.success(
        `钉钉同步完成：新增用户 ${stats.syncedUsers}、团队 ${stats.syncedTeams}、成员 ${stats.syncedMembers}`,
      );
      await loadUsers();
    } catch (err) {
      if (getHttpStatus(err) === 503) {
        message.error('钉钉未配置（DINGTALK_* 环境变量缺失），无法同步');
      } else {
        message.error(getErrorMessage(err));
      }
    } finally {
      setSyncing(false);
    }
  };

  /** 手动添加用户（A2）：走 POST /api/v1/auth/register 创建本地账号。 */
  const handleRegisterUser = async () => {
    let values: { username: string; password: string; name?: string };
    try {
      values = await regForm.validateFields();
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    setRegistering(true);
    try {
      await register({
        username: values.username.trim(),
        password: values.password,
        ...(values.name?.trim() ? { name: values.name.trim() } : {}),
      });
      message.success('用户已创建');
      setRegisterOpen(false);
      regForm.resetFields();
      await loadUsers();
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setRegistering(false);
    }
  };

  const columns: ColumnsType<TeamNode> = [
    { title: '编码', dataIndex: 'code', width: 140 },
    { title: '名称', dataIndex: 'name' },
    {
      title: '层级',
      dataIndex: 'parentId',
      width: 90,
      render: (v?: string) =>
        v ? <Tag color="blue">二级小组</Tag> : <Tag color="green">一级团队</Tag>,
    },
    {
      title: '流程模板',
      key: 'template',
      width: 240,
      render: (_, team) => (
        <Typography.Text type="secondary">
          {resolveTeamTemplateRef(team, team.parentId ? teamById.get(team.parentId) : undefined)}
        </Typography.Text>
      ),
    },
    { title: '描述', dataIndex: 'description', ellipsis: true },
    {
      title: '操作',
      key: 'action',
      width: 200,
      render: (_, team) => (
        <Space size={4}>
          <Button size="small" onClick={() => void openMembers(team)}>
            成员
          </Button>
          {!team.parentId && (
            <Button size="small" type="dashed" onClick={() => openCreate(team.id)}>
              新建子团队
            </Button>
          )}
        </Space>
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
    <Card
      title="团队管理"
      extra={
        <Typography.Text type="secondary">最多两级：一级团队 → 二级小团队</Typography.Text>
      }
    >
      <Space style={{ marginBottom: 16 }}>
        <Button type="primary" onClick={() => openCreate()}>
          创建团队
        </Button>
        {tree.length > 0 && (
          <Typography.Text type="secondary">树形展开/收起：一级团队下可建二级小团队</Typography.Text>
        )}
      </Space>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={tree}
        pagination={false}
        expandable={{ defaultExpandAllRows: true }}
      />

      <Modal
        title={createParentId ? '创建子团队（二级）' : '创建团队'}
        open={createOpen}
        onOk={() => void handleCreate()}
        onCancel={() => setCreateOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="code" label="编码" rules={[{ required: true }]}>
            <Input placeholder="如 flight / flight-inner" />
          </Form.Item>
          <Form.Item name="name" label="名称" rules={[{ required: true }]}>
            <Input placeholder="如 机票团队 / 机票核心小组" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={2} />
          </Form.Item>
          <Form.Item
            name="parentId"
            label="上级团队（一级）"
            extra={createParentId ? '子团队挂在所选一级团队下（最多两级）' : '留空 = 创建一级团队'}
          >
            <Select
              allowClear
              placeholder="留空 = 一级团队"
              disabled={!!createParentId}
              options={rootTeams.map((t) => ({ label: `${t.name}（${t.code}）`, value: t.id }))}
            />
          </Form.Item>
          <Form.Item
            name="templateId"
            label="挂载流程模板"
            extra="留空 = 继承默认 (dlc/default-flow)；二级团队选自己的模板可覆盖一级"
          >
            <Select
              allowClear
              placeholder="继承默认 (dlc/default-flow)"
              options={templates.map((t) => ({
                label: `${t.name}（${t.code}@${t.version}）`,
                value: t.id,
              }))}
            />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={drawerTeam ? `成员 — ${drawerTeam.name}` : '成员'}
        open={!!drawerTeam}
        onClose={() => setDrawerTeam(undefined)}
        width={480}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          {users.length === 0 && (
            <Alert
              type="warning"
              showIcon
              message="用户列表为空（后端数据问题）"
              description={
                <>
                  GET /api/v1/users 当前只返回了管理员/空列表 —— 属后端用户数据问题，前端仅如实展示。
                  可通过下方「同步钉钉用户」从钉钉通讯录导入，或「手动添加用户」创建本地账号（register）。
                </>
              }
            />
          )}
          <Space.Compact style={{ width: '100%' }}>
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
          <Space wrap>
            <Button icon={<SyncOutlined />} loading={syncing} onClick={() => void handleDingtalkSync()}>
              同步钉钉用户
            </Button>
            <Button
              icon={<UserAddOutlined />}
              onClick={() => {
                regForm.resetFields();
                setRegisterOpen(true);
              }}
            >
              手动添加用户
            </Button>
          </Space>
          <Table
            rowKey="id"
            size="small"
            columns={memberColumns}
            dataSource={members}
            pagination={false}
          />
        </Space>
      </Drawer>

      {/* 手动添加用户（register 入口，A2） */}
      <Modal
        title="手动添加用户"
        open={registerOpen}
        onOk={() => void handleRegisterUser()}
        confirmLoading={registering}
        onCancel={() => setRegisterOpen(false)}
        okText="创建"
      >
        <Form form={regForm} layout="vertical">
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input placeholder="用户名" autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            rules={[
              { required: true, message: '请输入密码' },
              { min: 6, message: '密码至少 6 位' },
            ]}
          >
            <Input.Password placeholder="密码（至少 6 位）" autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="name" label="姓名">
            <Input placeholder="姓名（默认同用户名）" />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}
