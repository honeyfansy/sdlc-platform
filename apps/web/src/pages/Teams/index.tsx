import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  App,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  createTeam,
  getTeamMembers,
  getTeams,
  getTeamTree,
  getTemplates,
  getUsers,
  register,
  type RequirementTemplate,
  type Team,
  type TeamMember,
  type TeamNode,
  type User,
} from '@/services/org';
import { canManageTeam, isGlobalAdmin } from '@/utils/permission';
import { getErrorMessage } from '@/utils/error';
import { loadCurrentUser } from '@/utils/auth';
import MemberDrawer from './MemberDrawer';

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
  const [users, setUsers] = useState<User[]>([]);
  /** 各团队成员名单（用于 lead/子管理员仅见本团队的权限过滤）。 */
  const [membersByTeam, setMembersByTeam] = useState<Map<string, TeamMember[]>>(new Map());
  const [createOpen, setCreateOpen] = useState(false);
  /** 创建子团队时预填的上级团队 id（空 = 创建一级团队） */
  const [createParentId, setCreateParentId] = useState<string>();
  const [drawerTeam, setDrawerTeam] = useState<Team>();
  const [form] = Form.useForm();
  /** 手动添加用户（register 入口，A2） */
  const [regForm] = Form.useForm<{ username: string; password: string; name?: string }>();
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registering, setRegistering] = useState(false);

  /** 当前登录用户（本地登录态，来自 localStorage）。 */
  const currentUser = useMemo(() => loadCurrentUser(), []);
  const isAdmin = isGlobalAdmin(currentUser);

  const loadTeams = useCallback(async () => {
    try {
      const [flat, t] = await Promise.all([getTeams(), getTeamTree()]);
      setTeams(flat);
      setTree(t);
      // 非全局管理员需按 lead/子管理员身份过滤：拉各团队成员名单（单队失败降级为空，不影响整体）。
      if (!isAdmin) {
        const map = new Map<string, TeamMember[]>();
        await Promise.all(
          flat.map(async (team) => {
            try {
              map.set(team.id, await getTeamMembers(team.id));
            } catch {
              map.set(team.id, []);
            }
          }),
        );
        setMembersByTeam(map);
      }
    } catch {
      message.error('加载团队失败');
    }
  }, [isAdmin]);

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

  /** 全局管理员展示全部团队；lead/子管理员仅本团队（canManageTeam 判定）。 */
  const visibleTree = useMemo(() => {
    if (isAdmin) return tree;
    const myTeamIds = new Set<string>();
    for (const [teamId, ms] of membersByTeam) {
      if (canManageTeam(currentUser, ms)) myTeamIds.add(teamId);
    }
    const filterNodes = (nodes: TeamNode[]): TeamNode[] =>
      nodes.flatMap((n) => {
        const children = n.children ? filterNodes(n.children) : undefined;
        return myTeamIds.has(n.id) || children?.length ? [{ ...n, children }] : [];
      });
    return filterNodes(tree);
  }, [isAdmin, tree, membersByTeam, currentUser]);

  const openMembers = (team: Team) => {
    setDrawerTeam(team);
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

  /**
   * 手动添加用户（A2）：走 POST /api/v1/auth/register 创建本地账号。
   */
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

  /** 当前用户是否该团队 lead（父 lead 可对其一级团队新建子团队）。 */
  const isLeadOf = (teamId: string): boolean => {
    if (!currentUser) return false;
    const ms = membersByTeam.get(teamId) ?? [];
    return ms.some((m) => m.userId === currentUser.id && m.role === 'lead');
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
          {!team.parentId && (isAdmin || isLeadOf(team.id)) && (
            <Button size="small" type="dashed" onClick={() => openCreate(team.id)}>
              新建子团队
            </Button>
          )}
        </Space>
      ),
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
        {isAdmin && (
          <Button type="primary" onClick={() => openCreate()}>
            创建团队
          </Button>
        )}
        {tree.length > 0 && (
          <Typography.Text type="secondary">树形展开/收起：一级团队下可建二级小团队</Typography.Text>
        )}
      </Space>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={visibleTree}
        pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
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

      <MemberDrawer
        team={drawerTeam}
        currentUser={currentUser}
        users={users}
        onClose={() => setDrawerTeam(undefined)}
        onOpenRegister={() => {
          regForm.resetFields();
          setRegisterOpen(true);
        }}
      />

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
