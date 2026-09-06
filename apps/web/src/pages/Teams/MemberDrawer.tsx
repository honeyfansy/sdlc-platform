import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Drawer,
  Form,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import { UserAddOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import {
  addTeamMember,
  getTeamMembers,
  removeTeamMember,
  setMemberSubAdmin,
  setUserStatus,
  updateMemberFunctionalRole,
  type Team,
  type TeamMember,
  type User,
} from '@/services/org';
import { canDelegateSubAdmin, canManageTeam, isGlobalAdmin } from '@/utils/permission';
import { getErrorMessage } from '@/utils/error';
import { userLabel } from '@/utils/users';

/** 内置 MVP 职能角色（对齐后端 RACI 推导：product / architect / tech-lead / test-lead）。 */
const FUNCTIONAL_ROLE_OPTIONS = [
  { value: 'product', label: '产品 (product)' },
  { value: 'architect', label: '架构师 (architect)' },
  { value: 'tech-lead', label: '技术负责人 (tech-lead)' },
  { value: 'test-lead', label: '测试负责人 (test-lead)' },
];

interface MemberDrawerProps {
  /** 打开的团队；undefined = 关闭抽屉。 */
  team?: Team;
  currentUser: User | null;
  /** 成员候选（用于添加成员/借调选人）。 */
  users: User[];
  onClose: () => void;
  /** 打开「手动添加用户」弹窗（register 入口，由父组件持有）。 */
  onOpenRegister: () => void;
}

/**
 * 团队成员维护抽屉（Task 7b）：
 *   - 成员数据来自 getTeamMembers(teamId)（GET /teams/:id/members，member 含 subAdmin/functionalRole/user）；
 *   - 成员列：disabled 灰显 + 「已离职」Tag；团队角色；子管理员 Switch（canDelegateSubAdmin 可见可点）；
 *   - 职能角色 Select allowClear（canManageTeam 才可改）；离职标记（canManageTeam 且全局管理员才显示）；
 *   - 移除（canManageTeam 才可点）；「添加成员 / 借调」共用同一表单（借调加说明文案）。
 */
export default function MemberDrawer({
  team,
  currentUser,
  users,
  onClose,
  onOpenRegister,
}: MemberDrawerProps) {
  const { message } = App.useApp();
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [loading, setLoading] = useState(false);
  /** 添加成员弹窗模式：undefined = 关闭；'add' = 添加成员；'borrow' = 借调。 */
  const [addMode, setAddMode] = useState<'add' | 'borrow'>();
  const [adding, setAdding] = useState(false);
  const [addForm] = Form.useForm<{ userId: string; role: 'lead' | 'member' }>();

  const load = useCallback(
    async (teamId: string) => {
      setLoading(true);
      try {
        setMembers(await getTeamMembers(teamId));
      } catch (err) {
        message.error(getErrorMessage(err));
        setMembers([]);
      } finally {
        setLoading(false);
      }
    },
    [message],
  );

  useEffect(() => {
    if (!team) {
      setMembers([]);
      return;
    }
    void load(team.id);
  }, [team, load]);

  const canManage = useMemo(() => canManageTeam(currentUser, members), [currentUser, members]);
  const canDelegate = useMemo(
    () => canDelegateSubAdmin(currentUser, members),
    [currentUser, members],
  );
  /** 离职标记：后端 PATCH /users/:id 仅全局管理员，故此处额外叠加 isGlobalAdmin。 */
  const canMarkStatus = canManage && isGlobalAdmin(currentUser);

  const openAdd = (mode: 'add' | 'borrow') => {
    addForm.resetFields();
    setAddMode(mode);
  };

  const handleAddMember = async () => {
    if (!team) return;
    let values: { userId: string; role: 'lead' | 'member' };
    try {
      values = await addForm.validateFields();
    } catch {
      return; // 校验失败：antd 已展示字段错误
    }
    setAdding(true);
    try {
      await addTeamMember(team.id, values.userId, values.role);
      message.success(values.role === 'lead' ? '成员已添加并设为负责人' : '成员已添加');
      setAddMode(undefined);
      addForm.resetFields();
      await load(team.id);
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setAdding(false);
    }
  };

  const handleRemoveMember = async (member: TeamMember) => {
    if (!team) return;
    try {
      await removeTeamMember(team.id, member.userId);
      message.success('成员已移除');
      await load(team.id);
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  /** 委派/回收子管理员（仅 lead/全局管理员，后端 403 兜底）。 */
  const handleSubAdmin = async (member: TeamMember, subAdmin: boolean) => {
    if (!team) return;
    try {
      await setMemberSubAdmin(team.id, member.userId, subAdmin);
      message.success(subAdmin ? '已委派子管理员' : '已回收子管理员');
      await load(team.id);
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  /** 设置/清空职能角色（空 = 清空）。 */
  const handleFunctionalRole = async (member: TeamMember, value?: string) => {
    if (!team) return;
    try {
      await updateMemberFunctionalRole(team.id, member.userId, value ?? '');
      message.success('职能角色已更新');
      await load(team.id);
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  /** 标记离职 / 恢复（仅全局管理员）。 */
  const handleToggleStatus = async (member: TeamMember) => {
    if (!team) return;
    const resigned = member.user?.status === 'disabled';
    const next = resigned ? 'active' : 'disabled';
    try {
      await setUserStatus(member.userId, next);
      message.success(resigned ? '已恢复在职' : '已标记离职');
      await load(team.id);
    } catch (err) {
      message.error(getErrorMessage(err));
    }
  };

  const columns: ColumnsType<TeamMember> = [
    {
      title: '成员',
      dataIndex: 'userId',
      render: (_, m) => {
        const resigned = m.user?.status === 'disabled';
        return (
          <Space size={4}>
            <Typography.Text type={resigned ? 'secondary' : undefined} disabled={resigned}>
              {m.user ? userLabel(m.user, users) : m.userId}
            </Typography.Text>
            {resigned && <Tag>已离职</Tag>}
          </Space>
        );
      },
    },
    {
      title: '团队角色',
      dataIndex: 'role',
      width: 110,
      render: (v: TeamMember['role']) =>
        v === 'lead' ? <Tag color="blue">团队负责人</Tag> : <Tag>成员</Tag>,
    },
    {
      title: '子管理员',
      key: 'subAdmin',
      width: 90,
      render: (_, m) => {
        if (!canDelegate) return <Typography.Text type="secondary">-</Typography.Text>;
        const isLead = m.role === 'lead';
        return (
          <Switch
            size="small"
            checked={isLead || m.subAdmin === true}
            disabled={isLead}
            onChange={(checked) => void handleSubAdmin(m, checked)}
          />
        );
      },
    },
    {
      title: '职能角色',
      key: 'functionalRole',
      width: 200,
      render: (_, m) => (
        <Select
          size="small"
          allowClear
          style={{ width: 180 }}
          placeholder="未标注"
          value={m.functionalRole}
          disabled={!canManage}
          options={FUNCTIONAL_ROLE_OPTIONS}
          onChange={(value?: string) => void handleFunctionalRole(m, value)}
        />
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 180,
      render: (_, m) => {
        const resigned = m.user?.status === 'disabled';
        return (
          <Space size={4}>
            {canMarkStatus && (
              <Button size="small" onClick={() => void handleToggleStatus(m)}>
                {resigned ? '恢复' : '标记离职'}
              </Button>
            )}
            <Button size="small" danger disabled={!canManage} onClick={() => void handleRemoveMember(m)}>
              移除
            </Button>
          </Space>
        );
      },
    },
  ];

  return (
    <Drawer title={team ? `成员 — ${team.name}` : '成员'} open={!!team} onClose={onClose} width={860}>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {users.length === 0 && (
          <Alert
            type="warning"
            showIcon
            message="用户列表为空（后端数据问题）"
            description={
              <>
                GET /api/v1/users 当前只返回了管理员/空列表 —— 属后端用户数据问题，前端仅如实展示。
                可通过「手动添加用户」创建本地账号，或由钉钉登录时自动建号。
              </>
            }
          />
        )}
        <Space wrap>
          {canManage && (
            <>
              <Button type="primary" onClick={() => openAdd('add')}>
                添加成员
              </Button>
              <Button onClick={() => openAdd('borrow')}>借调</Button>
            </>
          )}
          <Button icon={<UserAddOutlined />} onClick={onOpenRegister}>
            手动添加用户
          </Button>
        </Space>
        <Table<TeamMember>
          rowKey="id"
          size="small"
          loading={loading}
          columns={columns}
          dataSource={members}
          pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
          scroll={{ x: 720 }}
        />
      </Space>

      <Modal
        title={addMode === 'borrow' ? '借调成员' : '添加成员'}
        open={!!addMode}
        forceRender
        onOk={() => void handleAddMember()}
        confirmLoading={adding}
        onCancel={() => setAddMode(undefined)}
        okText="添加"
      >
        {addMode === 'borrow' && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message="借调：跨团队共享成员"
            description="该成员保留原团队身份，同时加入本团队（同 (teamId, userId) 幂等覆盖角色）。"
          />
        )}
        <Form form={addForm} layout="vertical">
          <Form.Item name="userId" label="成员" rules={[{ required: true, message: '请选择成员' }]}>
            <Select
              placeholder="选用户"
              options={users.map((u) => ({ label: userLabel(u, users), value: u.id }))}
              showSearch
              optionFilterProp="label"
            />
          </Form.Item>
          <Form.Item name="role" label="团队角色" initialValue="member">
            <Select
              options={[
                { label: '成员', value: 'member' },
                { label: '负责人', value: 'lead' },
              ]}
            />
          </Form.Item>
        </Form>
      </Modal>
    </Drawer>
  );
}
