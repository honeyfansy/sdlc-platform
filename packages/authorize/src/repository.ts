/**
 * @dlc/authorize — 策略/授权/审计仓储（抽象接口 + InMemory/Postgres 双实现）。
 * 与 @dlc/org 同一模式：抽象接口 + 双实现，组合根注入。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { DecisionResponse, Grant, Policy } from './types.js';

export interface PolicyRepository {
  save(policy: Policy): Promise<void>;
  get(id: string): Promise<Policy | undefined>;
  list(enabledOnly?: boolean): Promise<Policy[]>;
  listByResource(resourceType: string): Promise<Policy[]>;
  remove(id: string): Promise<void>;
}

export interface GrantRepository {
  save(grant: Grant): Promise<void>;
  get(id: string): Promise<Grant | undefined>;
  find(resourceId: string, subjectId: string): Promise<Grant | undefined>;
  listBySubject(subjectId: string): Promise<Grant[]>;
  remove(id: string): Promise<void>;
}

export interface AuditEntry {
  id: string;
  subjectId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  decision: DecisionResponse['decision'];
  reason: string;
  matchedPolicy?: string;
  kind: 'decision' | 'delegate' | 'grant-change';
  detail?: Record<string, unknown>;
  createdAt: string;
}

export interface AuditRepository {
  append(entry: AuditEntry): Promise<void>;
  listBySubject(subjectId: string, limit?: number): Promise<AuditEntry[]>;
  listByResource(resourceType: string, resourceId: string): Promise<AuditEntry[]>;
}

export interface AuthorizeRepository {
  policies: PolicyRepository;
  grants: GrantRepository;
  audit: AuditRepository;
}

// ===========================================================================
// InMemory
// ===========================================================================

class InMemoryPolicyRepository implements PolicyRepository {
  private readonly store = new Map<string, Policy>();
  async save(p: Policy): Promise<void> { this.store.set(p.id, { ...p }); }
  async get(id: string): Promise<Policy | undefined> {
    const p = this.store.get(id); return p === undefined ? undefined : { ...p };
  }
  async list(enabledOnly = false): Promise<Policy[]> {
    return [...this.store.values()].filter((p) => !enabledOnly || p.enabled).map((p) => ({ ...p }));
  }
  async listByResource(resourceType: string): Promise<Policy[]> {
    return [...this.store.values()].filter((p) => p.resourceType === resourceType).map((p) => ({ ...p }));
  }
  async remove(id: string): Promise<void> { this.store.delete(id); }
}

class InMemoryGrantRepository implements GrantRepository {
  private readonly store = new Map<string, Grant>();
  async save(g: Grant): Promise<void> { this.store.set(g.id, { ...g }); }
  async get(id: string): Promise<Grant | undefined> {
    const g = this.store.get(id); return g === undefined ? undefined : { ...g };
  }
  async find(resourceId: string, subjectId: string): Promise<Grant | undefined> {
    const g = [...this.store.values()].find((x) => x.resourceId === resourceId && x.subjectId === subjectId);
    return g === undefined ? undefined : { ...g };
  }
  async listBySubject(subjectId: string): Promise<Grant[]> {
    return [...this.store.values()].filter((g) => g.subjectId === subjectId).map((g) => ({ ...g }));
  }
  async remove(id: string): Promise<void> { this.store.delete(id); }
}

class InMemoryAuditRepository implements AuditRepository {
  private readonly store: AuditEntry[] = [];
  async append(entry: AuditEntry): Promise<void> { this.store.push({ ...entry }); }
  async listBySubject(subjectId: string, limit = 100): Promise<AuditEntry[]> {
    return this.store.filter((e) => e.subjectId === subjectId).slice(-limit).map((e) => ({ ...e }));
  }
  async listByResource(resourceType: string, resourceId: string): Promise<AuditEntry[]> {
    return this.store.filter((e) => e.resourceType === resourceType && e.resourceId === resourceId).map((e) => ({ ...e }));
  }
}

export function createInMemoryAuthorizeRepository(): AuthorizeRepository {
  return {
    policies: new InMemoryPolicyRepository(),
    grants: new InMemoryGrantRepository(),
    audit: new InMemoryAuditRepository(),
  };
}

// ===========================================================================
// Postgres
// ===========================================================================

export type PostgresAuthorizeOptions = pg.Pool | pg.PoolConfig | string;

export async function ensureAuthorizeSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/003-policy.sql', import.meta.url), 'utf8');
  await pool.query(ddl);
}

function isPgPool(v: unknown): v is pg.Pool {
  return typeof v === 'object' && v !== null
    && typeof (v as pg.Pool).query === 'function' && typeof (v as pg.Pool).end === 'function';
}
function resolveConn(v: pg.PoolConfig | string | undefined): string {
  const fallback = process.env.DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';
  if (typeof v === 'string') return v.trim() === '' ? fallback : v;
  if (v !== undefined) return v.connectionString ?? fallback;
  return fallback;
}
function iso(d: Date | null | undefined): string | undefined { return d == null ? undefined : d.toISOString(); }
function jsonOrNull(v: unknown): string | null { return v === undefined ? null : JSON.stringify(v); }

interface PolicyRow {
  id: string; name: string; version: string | null; effect: Policy['effect'];
  actions: unknown[]; resource_type: string; match: Policy['match']; condition: Policy['condition'] | null;
  priority: number | null; effective_from: Date | null; effective_to: Date | null;
  enabled: boolean; created_at: Date | null; updated_at: Date | null;
}
function rowToPolicy(r: PolicyRow): Policy {
  return {
    id: r.id, name: r.name,
    ...(r.version != null ? { version: r.version } : {}),
    effect: r.effect, actions: r.actions as string[], resourceType: r.resource_type, match: r.match,
    ...(r.condition != null ? { condition: r.condition } : {}),
    ...(r.priority != null ? { priority: r.priority } : {}),
    ...(iso(r.effective_from) !== undefined ? { effectiveFrom: iso(r.effective_from) } : {}),
    ...(iso(r.effective_to) !== undefined ? { effectiveTo: iso(r.effective_to) } : {}),
    enabled: r.enabled,
    ...(iso(r.created_at) !== undefined ? { createdAt: iso(r.created_at) } : {}),
    ...(iso(r.updated_at) !== undefined ? { updatedAt: iso(r.updated_at) } : {}),
  };
}

class PostgresPolicyRepository implements PolicyRepository {
  constructor(private readonly pool: pg.Pool) {}
  async save(p: Policy): Promise<void> {
    await this.pool.query(
      `INSERT INTO policy (id,name,version,effect,actions,resource_type,match,condition,priority,effective_from,effective_to,enabled,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, version=EXCLUDED.version, effect=EXCLUDED.effect,
         actions=EXCLUDED.actions, resource_type=EXCLUDED.resource_type, match=EXCLUDED.match,
         condition=EXCLUDED.condition, priority=EXCLUDED.priority, effective_from=EXCLUDED.effective_from,
         effective_to=EXCLUDED.effective_to, enabled=EXCLUDED.enabled, updated_at=EXCLUDED.updated_at`,
      [p.id, p.name, p.version ?? null, p.effect, JSON.stringify(p.actions), p.resourceType,
       JSON.stringify(p.match), jsonOrNull(p.condition), p.priority ?? null, p.effectiveFrom ?? null,
       p.effectiveTo ?? null, p.enabled, p.createdAt ?? null, new Date().toISOString()],
    );
  }
  async get(id: string): Promise<Policy | undefined> {
    const { rows } = await this.pool.query<PolicyRow>('SELECT * FROM policy WHERE id=$1', [id]);
    return rows[0] === undefined ? undefined : rowToPolicy(rows[0]);
  }
  async list(enabledOnly = false): Promise<Policy[]> {
    const { rows } = await this.pool.query<PolicyRow>(
      `SELECT * FROM policy${enabledOnly ? ' WHERE enabled=true' : ''}`,
    );
    return rows.map(rowToPolicy);
  }
  async listByResource(resourceType: string): Promise<Policy[]> {
    const { rows } = await this.pool.query<PolicyRow>(
      'SELECT * FROM policy WHERE resource_type=$1', [resourceType],
    );
    return rows.map(rowToPolicy);
  }
  async remove(id: string): Promise<void> { await this.pool.query('DELETE FROM policy WHERE id=$1', [id]); }
}

interface GrantRow {
  id: string; resource_id: string; subject_id: string; effect: Grant['effect'];
  expires_at: Date | null; created_at: Date | null;
}
function rowToGrant(r: GrantRow): Grant {
  return {
    id: r.id, resourceId: r.resource_id, subjectId: r.subject_id, effect: r.effect,
    ...(iso(r.expires_at) !== undefined ? { expiresAt: iso(r.expires_at) } : {}),
    ...(iso(r.created_at) !== undefined ? { createdAt: iso(r.created_at) } : {}),
  };
}
class PostgresGrantRepository implements GrantRepository {
  constructor(private readonly pool: pg.Pool) {}
  async save(g: Grant): Promise<void> {
    await this.pool.query(
      `INSERT INTO grant (id,resource_id,subject_id,effect,expires_at,created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (resource_id, subject_id) DO UPDATE SET effect=EXCLUDED.effect, expires_at=EXCLUDED.expires_at`,
      [g.id, g.resourceId, g.subjectId, g.effect, g.expiresAt ?? null, g.createdAt ?? null],
    );
  }
  async get(id: string): Promise<Grant | undefined> {
    const { rows } = await this.pool.query<GrantRow>('SELECT * FROM grant WHERE id=$1', [id]);
    return rows[0] === undefined ? undefined : rowToGrant(rows[0]);
  }
  async find(resourceId: string, subjectId: string): Promise<Grant | undefined> {
    const { rows } = await this.pool.query<GrantRow>(
      'SELECT * FROM grant WHERE resource_id=$1 AND subject_id=$2', [resourceId, subjectId],
    );
    return rows[0] === undefined ? undefined : rowToGrant(rows[0]);
  }
  async listBySubject(subjectId: string): Promise<Grant[]> {
    const { rows } = await this.pool.query<GrantRow>('SELECT * FROM grant WHERE subject_id=$1', [subjectId]);
    return rows.map(rowToGrant);
  }
  async remove(id: string): Promise<void> { await this.pool.query('DELETE FROM grant WHERE id=$1', [id]); }
}

interface AuditRow {
  id: string; subject_id: string; action: string; resource_type: string; resource_id: string;
  decision: AuditEntry['decision']; reason: string; matched_policy: string | null;
  kind: AuditEntry['kind']; detail: Record<string, unknown> | null; created_at: Date;
}
function rowToAudit(r: AuditRow): AuditEntry {
  return {
    id: r.id, subjectId: r.subject_id, action: r.action, resourceType: r.resource_type,
    resourceId: r.resource_id, decision: r.decision, reason: r.reason,
    ...(r.matched_policy != null ? { matchedPolicy: r.matched_policy } : {}),
    kind: r.kind,
    ...(r.detail != null ? { detail: r.detail } : {}),
    createdAt: iso(r.created_at) ?? '',
  };
}
class PostgresAuditRepository implements AuditRepository {
  constructor(private readonly pool: pg.Pool) {}
  async append(e: AuditEntry): Promise<void> {
    await this.pool.query(
      `INSERT INTO authz_audit (id,subject_id,action,resource_type,resource_id,decision,reason,matched_policy,kind,detail,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [e.id, e.subjectId, e.action, e.resourceType, e.resourceId, e.decision, e.reason,
       e.matchedPolicy ?? null, e.kind, jsonOrNull(e.detail), e.createdAt],
    );
  }
  async listBySubject(subjectId: string, limit = 100): Promise<AuditEntry[]> {
    const { rows } = await this.pool.query<AuditRow>(
      'SELECT * FROM authz_audit WHERE subject_id=$1 ORDER BY created_at DESC LIMIT $2', [subjectId, limit],
    );
    return rows.map(rowToAudit);
  }
  async listByResource(resourceType: string, resourceId: string): Promise<AuditEntry[]> {
    const { rows } = await this.pool.query<AuditRow>(
      'SELECT * FROM authz_audit WHERE resource_type=$1 AND resource_id=$2 ORDER BY created_at DESC',
      [resourceType, resourceId],
    );
    return rows.map(rowToAudit);
  }
}

export class PostgresAuthorizeRepository implements AuthorizeRepository {
  readonly policies: PolicyRepository;
  readonly grants: GrantRepository;
  readonly audit: AuditRepository;
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(opts?: PostgresAuthorizeOptions) {
    if (isPgPool(opts)) { this.pool = opts; this.ownsPool = false; }
    else {
      const config: pg.PoolConfig = typeof opts === 'object' && opts !== null
        ? { ...opts, connectionString: resolveConn(opts) }
        : { connectionString: resolveConn(typeof opts === 'string' ? opts : undefined) };
      this.pool = new pg.Pool(config);
      this.ownsPool = true;
    }
    this.policies = new PostgresPolicyRepository(this.pool);
    this.grants = new PostgresGrantRepository(this.pool);
    this.audit = new PostgresAuditRepository(this.pool);
  }
  async ensureSchema(): Promise<void> { await ensureAuthorizeSchema(this.pool); }
  async close(): Promise<void> { if (this.ownsPool) await this.pool.end(); }
}
