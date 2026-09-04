/**
 * @dlc/api — 钉钉登录骨架（读环境变量，配置就绪即用）。
 *
 * 流程（参考 baize 双通道 + cadence 服务端 state 防 CSRF）：
 *   - PC 扫码/OAuth：GET /api/v1/auth/dingtalk/authorize 生成 state 302 跳钉钉，
 *     回调 GET /api/v1/auth/dingtalk/callback?code&state 验 state → 换 token → unionId 落库；
 *   - 钉钉内 H5 免登：POST /api/v1/auth/dingtalk/login {code}（requestAuthCode 拿到的 code）→ 同上。
 *
 * 配置（全部走 env，不落库、不写死）：
 *   DINGTALK_APP_KEY / DINGTALK_APP_SECRET / DINGTALK_CORP_ID（三者缺一不可）
 *   DINGTALK_CALLBACK_URL（可选兜底，缺省不配置）：回调地址按请求 Host 动态推导，
 *   用哪个域名访问就回调到哪个域名（localhost/127.0.0.1/正式域名各回各的），
 *   仅在取不到 Host 时才回退到 DINGTALK_CALLBACK_URL。
 * 未配置（缺 APP_KEY/SECRET/CORP_ID）时端点返回 503 + 明确提示（不静默失败）。
 *
 * 钉钉通讯录同步（部门/用户批量落库 + 借调映射）依赖企业 access_token + 通讯录权限，
 * 属下一阶段；本文件先打通「登录 → unionId 唯一落库」闭环。
 */
import type { FastifyInstance } from 'fastify';
import type { OrgRepository, User } from '@dlc/org';

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : undefined;
}

function config(): { appKey: string; appSecret: string; corpId: string; callbackUrl?: string } | undefined {
  const appKey = env('DINGTALK_APP_KEY');
  const appSecret = env('DINGTALK_APP_SECRET');
  const corpId = env('DINGTALK_CORP_ID');
  // 回调地址非必需：动态推导为主（resolveCallbackUrl 按请求 Host 决定），缺省不配置。
  const callbackUrl = env('DINGTALK_CALLBACK_URL');
  if (!appKey || !appSecret || !corpId) return undefined;
  return { appKey, appSecret, corpId, ...(callbackUrl !== undefined ? { callbackUrl } : {}) };
}

/** state 防 CSRF（MVP 内存态；生产应换服务端 session 存储） */
const states = new Map<string, { createdAt: number }>();
const STATE_TTL_MS = 5 * 60 * 1000;

function uuid(): string {
  return crypto.randomUUID();
}

/** 用授权码换钉钉用户（unionId/nick/avatar/email）。 */
async function exchangeDingtalkUser(
  code: string,
  cfg: { appKey: string; appSecret: string },
): Promise<{ unionId: string; name: string; avatar?: string; email?: string }> {
  const tokenRes = await fetch('https://api.dingtalk.com/v1.0/oauth2/userAccessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId: cfg.appKey,
      clientSecret: cfg.appSecret,
      code,
      grantType: 'authorization_code',
    }),
  });
  const tokenBody = (await tokenRes.json()) as { accessToken?: string; message?: string };
  if (!tokenRes.ok || !tokenBody.accessToken) {
    throw Object.assign(
      new Error(`钉钉换 token 失败: ${tokenBody.message ?? tokenRes.status}`),
      { statusCode: 502 },
    );
  }
  const meRes = await fetch('https://api.dingtalk.com/v1.0/contact/users/me', {
    headers: { 'x-acs-dingtalk-access-token': tokenBody.accessToken },
  });
  const meBody = (await meRes.json()) as {
    unionId?: string;
    nick?: string;
    avatarUrl?: string;
    /** 钉钉个人邮箱（部分企业未维护该字段，可能缺失） */
    email?: string;
    message?: string;
  };
  if (!meRes.ok || !meBody.unionId) {
    throw Object.assign(
      new Error(`钉钉取用户失败: ${meBody.message ?? meRes.status}`),
      { statusCode: 502 },
    );
  }
  return {
    unionId: meBody.unionId,
    name: meBody.nick ?? meBody.unionId,
    ...(meBody.avatarUrl ? { avatar: meBody.avatarUrl } : {}),
    ...(meBody.email ? { email: meBody.email } : {}),
  };
}

/** unionId 落库（唯一键并发冲突重查后返回既有用户）。 */
async function upsertDingtalkUser(
  org: OrgRepository,
  info: { unionId: string; name: string; avatar?: string; email?: string },
): Promise<User> {
  // 已存在（按 unionId 命中）直接返回：不覆盖已有 username（幂等，避免覆盖手动绑定的本地名）。
  const existing = await org.users.getByUnionId(info.unionId);
  if (existing) return existing;
  // username 派生：钉钉邮箱 @ 前缀（如 fansy.li@pkfare.com → fansy.li），trim 后非空才设置；
  // 无邮箱/空前缀时不设 username。自建与钉钉可同名并存，靠 auth_source 区分。
  const emailPrefix = info.email?.split('@')[0]?.trim() ?? '';
  const user: User = {
    id: uuid(),
    ...(emailPrefix !== '' ? { username: emailPrefix } : {}),
    dingtalkUnionId: info.unionId,
    name: info.name,
    ...(info.avatar ? { avatar: info.avatar } : {}),
    authSource: 'dingtalk',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await org.users.save(user);
  return user;
}

export interface DingtalkRoutesDeps {
  org: OrgRepository;
}

/**
 * 按请求动态推导回调地址（多主机：localhost / 127.0.0.1 / 局域网 IP / 生产域名）。
 * 优先 x-forwarded-host/proto（生产 nginx 会设置），否则回退 Host header；
 * 都取不到才用 DINGTALK_CALLBACK_URL（显式兜底，可选）。
 */
function resolveCallbackUrl(
  request: { headers: Record<string, unknown> },
  fallback?: string,
): string {
  const h = request.headers;
  const fwdHost = typeof h['x-forwarded-host'] === 'string' ? h['x-forwarded-host'] : '';
  const host = (fwdHost !== '' ? fwdHost : (typeof h.host === 'string' ? h.host : '')).trim();
  const fwdProto = typeof h['x-forwarded-proto'] === 'string' ? h['x-forwarded-proto'] : '';
  const proto = fwdProto !== '' ? fwdProto : 'http';
  if (host === '') return fallback ?? '';
  return `${proto}://${host}/api/v1/auth/dingtalk/callback`;
}

/** 注册钉钉登录路由（在 buildApp 内调用）。 */
export function registerDingtalkRoutes(app: FastifyInstance, deps: DingtalkRoutesDeps): void {
  const { org } = deps;

  app.get('/api/v1/auth/dingtalk/authorize', async (request, reply) => {
    const cfg = config();
    if (!cfg) {
      return reply
        .code(503)
        .send({ ok: false, error: { name: 'ConfigMissing', message: '钉钉未配置（DINGTALK_* 环境变量）' } });
    }
    const state = uuid();
    states.set(state, { createdAt: Date.now() });
    const callbackUrl = resolveCallbackUrl(request, cfg.callbackUrl);
    const url =
      `https://login.dingtalk.com/oauth2/auth?redirect_uri=${encodeURIComponent(callbackUrl)}` +
      `&response_type=code&client_id=${encodeURIComponent(cfg.appKey)}` +
      `&scope=openid&state=${state}&prompt=consent`;
    return reply.redirect(url);
  });

  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/api/v1/auth/dingtalk/callback',
    async (request, reply) => {
      const cfg = config();
      if (!cfg) {
        return reply.code(503).send({
          ok: false,
          error: { name: 'ConfigMissing', message: '钉钉未配置（DINGTALK_* 环境变量）' },
        });
      }
      const { code, state } = request.query;
      const saved = state ? states.get(state) : undefined;
      if (state) states.delete(state);
      if (!code || !saved || Date.now() - saved.createdAt > STATE_TTL_MS) {
        return reply.code(400).send({ ok: false, error: { name: 'BadState', message: 'state 非法或已过期' } });
      }
      const info = await exchangeDingtalkUser(code, cfg);
      const user = await upsertDingtalkUser(org, info);
      // 跳回前端登录页，携带 userId 交由前端落 localStorage
      return reply.redirect(`/login?userId=${encodeURIComponent(user.id)}&name=${encodeURIComponent(user.name)}`);
    },
  );

  app.post('/api/v1/auth/dingtalk/login', async (request, reply) => {
    const cfg = config();
    if (!cfg) {
      return reply.code(503).send({
        ok: false,
        error: { name: 'ConfigMissing', message: '钉钉未配置（DINGTALK_* 环境变量）' },
      });
    }
    const body = (request.body ?? {}) as { code?: string };
    if (typeof body.code !== 'string' || body.code.trim() === '') {
      return reply.code(400).send({ ok: false, error: { name: 'BadRequest', message: 'code 必填' } });
    }
    const info = await exchangeDingtalkUser(body.code, cfg);
    return upsertDingtalkUser(org, info);
  });
}
