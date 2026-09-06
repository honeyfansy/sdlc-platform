/**
 * @dlc/api — 门禁配置单元（GateProfile）与模板阶段绑定路由（M0/M2）。
 *
 * GateProfile = 一套可复用的 L1/L2/L3 门禁配置，多个流程模板的同一阶段可绑定复用
 * （改一处、多处生效，或锁定版本引用）。绑定按 (templateId, templateVersion, stageId) 落库，
 * 由 orc-config 在 mergeAndLock 冻结点展开并只严不松合并（F-1002）。
 *
 * 端点：
 *   GET    /api/v1/gate-profiles                                → 列表（?id=）
 *   GET    /api/v1/gate-profiles/:id/latest                     → 当前最新版本
 *   POST   /api/v1/gate-profiles                                → 新建版本（draft 语义：直接可被引用，版本不可变语义由 id@version 保证）
 *   PUT    /api/v1/gate-profiles/:id                            → 更新指定版本（body.version 定位）
 *   DELETE /api/v1/gate-profiles/:id                            → 删除（?version= 指定版本）
 *   GET    /api/v1/gate-profile-bindings?templateId=&templateVersion= → 列绑定
 *   PUT    /api/v1/gate-profile-bindings/:templateId/:templateVersion/:stageId → 保存绑定
 *   DELETE /api/v1/gate-profile-bindings/:templateId/:templateVersion/:stageId → 删除绑定
 *   GET    /api/v1/gate-meta                                    → UI 下拉元数据（schema/规则/evaluatorRef 名单）
 */
import type { FastifyInstance } from 'fastify';
import type { GateConfig } from '@dlc/contracts';
import type {
  GateProfile,
  GateProfileBinding,
  GateProfileBindingRepository,
  GateProfileRepository,
} from '@dlc/orc-config';
import { L2_RULE_IDS } from '@dlc/orc-gate';

export interface GateProfileRoutesDeps {
  gateProfileRepository: GateProfileRepository;
  gateProfileBindingRepository: GateProfileBindingRepository;
}

/** L1 schema 名（@dlc/contracts 已注册契约 schema 中可作 l1.schema 引用的子集） */
const L1_SCHEMA_NAMES = [
  'artifact-ref.schema.json',
  'architecture-schema.schema.json',
  'code-review-result.schema.json',
  'test-result-report.schema.json',
  'meta-header.schema.json',
];

/** 预置 L3 evaluatorRef 名单（确定性规则集 + 真实 LLM 评估器占位） */
const L3_EVALUATOR_REFS = [
  'rules/l3/traceability-gap@v1',
  'rules/l3/hardcoded-secret@v1',
  'rules/l3/nfr-missing@v1',
  'rules/l3/style-variance@v1',
  'evaluator/dev-l3',
];

class GateProfileNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'GateProfileNotFoundError';
  }
}

class GateProfileConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'GateProfileConflictError';
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`字段 ${field} 必填（非空字符串）`), { statusCode: 400 });
  }
  return value.trim();
}

/** 解析并规范化 GateConfig（只接受 l1.schema / l2.rules[] / l3.{evaluatorRef,mode}） */
function parseGates(body: unknown): GateConfig | undefined {
  if (body === undefined || body === null) return undefined;
  const g = body as Partial<GateConfig>;
  const out: GateConfig = {};
  if (g.l1 !== undefined) {
    if (typeof g.l1.schema !== 'string' || g.l1.schema.trim() === '') {
      throw Object.assign(new Error('gates.l1.schema 必须为非空字符串'), { statusCode: 400 });
    }
    out.l1 = { schema: g.l1.schema.trim() };
  }
  if (g.l2 !== undefined) {
    if (!Array.isArray(g.l2.rules) || g.l2.rules.some((r) => typeof r !== 'string' || r.trim() === '')) {
      throw Object.assign(new Error('gates.l2.rules 必须为非空字符串数组'), { statusCode: 400 });
    }
    out.l2 = { rules: g.l2.rules.map((r) => r.trim()) };
  }
  if (g.l3 !== undefined) {
    if (typeof g.l3.evaluatorRef !== 'string' || g.l3.evaluatorRef.trim() === '') {
      throw Object.assign(new Error('gates.l3.evaluatorRef 必填'), { statusCode: 400 });
    }
    if (g.l3.mode !== 'shadow' && g.l3.mode !== 'block') {
      throw Object.assign(new Error('gates.l3.mode 必须为 shadow|block'), { statusCode: 400 });
    }
    out.l3 = { evaluatorRef: g.l3.evaluatorRef.trim(), mode: g.l3.mode };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function registerGateProfileRoutes(app: FastifyInstance, deps: GateProfileRoutesDeps): void {
  const { gateProfileRepository, gateProfileBindingRepository } = deps;

  app.get('/api/v1/gate-meta', async () => ({
    l1Schemas: L1_SCHEMA_NAMES,
    l2Rules: [...L2_RULE_IDS],
    l3EvaluatorRefs: L3_EVALUATOR_REFS,
  }));

  app.get<{ Querystring: { id?: string } }>('/api/v1/gate-profiles', async (request) => {
    return gateProfileRepository.list(request.query.id);
  });

  app.get<{ Params: { id: string } }>('/api/v1/gate-profiles/:id/latest', async (request) => {
    const list = await gateProfileRepository.list(request.params.id);
    if (list.length === 0) {
      throw new GateProfileNotFoundError(`门禁配置单元不存在: ${request.params.id}`);
    }
    return list[0];
  });

  app.post<{ Body: Record<string, unknown> }>(
    '/api/v1/gate-profiles',
    { preHandler: app.requireAuth },
    async (request) => {
      const body = request.body ?? {};
      const id = requireString(body.id, 'id');
      const version = requireString(body.version, 'version');
      const name = requireString(body.name, 'name');
      const scope = body.scope === 'org' ? 'org' : 'platform';
      const gates = parseGates(body.gates);
      if (gates === undefined) {
        throw Object.assign(new Error('gates 必填（至少含 l1/l2/l3 之一）'), { statusCode: 400 });
      }
      if ((await gateProfileRepository.get(id, version)) !== undefined) {
        throw new GateProfileConflictError(`门禁配置单元 ${id}@${version} 已存在`);
      }
      const profile: GateProfile = {
        id,
        version,
        name,
        scope,
        gates,
        ...(typeof body.description === 'string' && body.description.trim() !== ''
          ? { description: body.description.trim() }
          : {}),
      };
      await gateProfileRepository.save(profile);
      return profile;
    },
  );

  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/v1/gate-profiles/:id',
    { preHandler: app.requireAuth },
    async (request) => {
      const id = request.params.id;
      const body = request.body ?? {};
      const version = requireString(body.version, 'version');
      const existing = await gateProfileRepository.get(id, version);
      if (existing === undefined) {
        throw new GateProfileNotFoundError(`门禁配置单元不存在: ${id}@${version}`);
      }
      let gates = existing.gates;
      if (body.gates !== undefined) {
        const parsed = parseGates(body.gates);
        if (parsed === undefined) {
          throw Object.assign(new Error('gates 至少含 l1/l2/l3 之一'), { statusCode: 400 });
        }
        gates = parsed;
      }
      const profile: GateProfile = {
        ...existing,
        ...(typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {}),
        ...(body.scope === 'platform' || body.scope === 'org' ? { scope: body.scope } : {}),
        gates,
        ...(body.description !== undefined
          ? { description: typeof body.description === 'string' ? body.description.trim() || undefined : undefined }
          : {}),
      };
      await gateProfileRepository.save(profile);
      return profile;
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { version?: string } }>(
    '/api/v1/gate-profiles/:id',
    { preHandler: app.requireAuth },
    async (request) => {
      const id = request.params.id;
      const version = request.query.version?.trim();
      if (version !== undefined && version !== '') {
        if ((await gateProfileRepository.get(id, version)) === undefined) {
          throw new GateProfileNotFoundError(`门禁配置单元不存在: ${id}@${version}`);
        }
        await gateProfileRepository.delete(id, version);
        return { ok: true, id, version, deleted: 1 };
      }
      const all = await gateProfileRepository.list(id);
      for (const p of all) await gateProfileRepository.delete(id, p.version);
      return { ok: true, id, deleted: all.length };
    },
  );

  app.get<{ Querystring: { templateId?: string; templateVersion?: string } }>(
    '/api/v1/gate-profile-bindings',
    async (request) => {
      const templateId = request.query.templateId?.trim();
      const templateVersion = request.query.templateVersion?.trim();
      if (templateId === undefined || templateId === '' || templateVersion === undefined || templateVersion === '') {
        throw Object.assign(new Error('templateId / templateVersion 必填'), { statusCode: 400 });
      }
      return gateProfileBindingRepository.listByTemplate(templateId, templateVersion);
    },
  );

  app.put<{ Params: { templateId: string; templateVersion: string; stageId: string }; Body: Record<string, unknown> }>(
    '/api/v1/gate-profile-bindings/:templateId/:templateVersion/:stageId',
    { preHandler: app.requireAuth },
    async (request) => {
      const { templateId, templateVersion, stageId } = request.params;
      const body = request.body ?? {};
      const profileId = requireString(body.profileId, 'profileId');
      const profileVersion =
        typeof body.profileVersion === 'string' && body.profileVersion.trim() !== ''
          ? body.profileVersion.trim()
          : undefined;
      if (profileVersion !== undefined) {
        if ((await gateProfileRepository.get(profileId, profileVersion)) === undefined) {
          throw new GateProfileNotFoundError(`门禁配置单元不存在: ${profileId}@${profileVersion}`);
        }
      } else {
        const list = await gateProfileRepository.list(profileId);
        if (list.length === 0) {
          throw new GateProfileNotFoundError(`门禁配置单元不存在: ${profileId}`);
        }
      }
      const binding: GateProfileBinding = {
        templateId,
        templateVersion,
        stageId,
        profileId,
        ...(profileVersion !== undefined ? { profileVersion } : {}),
      };
      await gateProfileBindingRepository.save(binding);
      return binding;
    },
  );

  app.delete<{ Params: { templateId: string; templateVersion: string; stageId: string } }>(
    '/api/v1/gate-profile-bindings/:templateId/:templateVersion/:stageId',
    { preHandler: app.requireAuth },
    async (request) => {
      const { templateId, templateVersion, stageId } = request.params;
      await gateProfileBindingRepository.delete(templateId, templateVersion, stageId);
      return { ok: true, templateId, templateVersion, stageId };
    },
  );
}
