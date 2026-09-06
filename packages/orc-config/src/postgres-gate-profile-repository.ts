/**
 * M-ORC-05 — Postgres 门禁配置单元/绑定仓储（配置即数据外置）。
 *
 * 与 InMemory* 实现同一接口（签名零改动），把 GateProfile / GateProfileBinding 持久化：
 * - gate_profile：主键 (id, version)，gates 存 jsonb（GateConfig）
 * - gate_profile_binding：主键 (template_id, template_version, stage_id)，profile_version 可空
 *
 * 连接管理（依赖倒置）：Pool 由组合根注入，本类不负责 close（与 PostgresTemplateRepository 一致）。
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ pg + node:* + 本包接口。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { GateConfig } from '@dlc/contracts';
import { compareVersions } from './template-repository.js';
import type {
  GateProfile,
  GateProfileBinding,
  GateProfileBindingRepository,
  GateProfileRepository,
} from './gate-profile.js';

/** 幂等建表（DDL 真源：src/sql/002-gate-profile.sql） */
export async function ensureGateProfileSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/002-gate-profile.sql', import.meta.url), 'utf8');
  await pool.query(ddl);
}

/** gate_profile 行 */
interface GateProfileRow {
  id: string;
  version: string;
  name: string;
  scope: GateProfile['scope'];
  description: string | null;
  gates: unknown;
}

/** gate_profile_binding 行 */
interface GateProfileBindingRow {
  template_id: string;
  template_version: string;
  stage_id: string;
  profile_id: string;
  profile_version: string | null;
}

function rowToProfile(row: GateProfileRow): GateProfile {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    scope: row.scope,
    ...(row.description != null ? { description: row.description } : {}),
    gates: row.gates as GateConfig,
  };
}

function rowToBinding(row: GateProfileBindingRow): GateProfileBinding {
  return {
    templateId: row.template_id,
    templateVersion: row.template_version,
    stageId: row.stage_id,
    profileId: row.profile_id,
    ...(row.profile_version != null ? { profileVersion: row.profile_version } : {}),
  };
}

/** Postgres 门禁配置单元仓储 */
export class PostgresGateProfileRepository implements GateProfileRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(profile: GateProfile): Promise<void> {
    await this.pool.query(
      `INSERT INTO gate_profile (id, version, name, scope, description, gates)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (id, version) DO UPDATE SET
         name        = EXCLUDED.name,
         scope       = EXCLUDED.scope,
         description = EXCLUDED.description,
         gates       = EXCLUDED.gates`,
      [
        profile.id,
        profile.version,
        profile.name,
        profile.scope,
        profile.description ?? null,
        JSON.stringify(profile.gates),
      ],
    );
  }

  async get(id: string, version: string): Promise<GateProfile | undefined> {
    const { rows } = await this.pool.query<GateProfileRow>(
      `SELECT id, version, name, scope, description, gates
       FROM gate_profile WHERE id = $1 AND version = $2`,
      [id, version],
    );
    const row = rows[0];
    return row === undefined ? undefined : rowToProfile(row);
  }

  async list(id?: string): Promise<GateProfile[]> {
    const { rows } =
      id === undefined
        ? await this.pool.query<GateProfileRow>(
            `SELECT id, version, name, scope, description, gates FROM gate_profile`,
          )
        : await this.pool.query<GateProfileRow>(
            `SELECT id, version, name, scope, description, gates FROM gate_profile WHERE id = $1`,
            [id],
          );
    return rows
      .map((row) => rowToProfile(row))
      .sort((a, b) => compareVersions(b.version, a.version));
  }

  async delete(id: string, version: string): Promise<void> {
    await this.pool.query('DELETE FROM gate_profile WHERE id = $1 AND version = $2', [id, version]);
  }
}

/** Postgres 模板阶段绑定仓储 */
export class PostgresGateProfileBindingRepository implements GateProfileBindingRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(binding: GateProfileBinding): Promise<void> {
    await this.pool.query(
      `INSERT INTO gate_profile_binding
         (template_id, template_version, stage_id, profile_id, profile_version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (template_id, template_version, stage_id) DO UPDATE SET
         profile_id      = EXCLUDED.profile_id,
         profile_version = EXCLUDED.profile_version`,
      [
        binding.templateId,
        binding.templateVersion,
        binding.stageId,
        binding.profileId,
        binding.profileVersion ?? null,
      ],
    );
  }

  async get(
    templateId: string,
    templateVersion: string,
    stageId: string,
  ): Promise<GateProfileBinding | undefined> {
    const { rows } = await this.pool.query<GateProfileBindingRow>(
      `SELECT template_id, template_version, stage_id, profile_id, profile_version
       FROM gate_profile_binding
       WHERE template_id = $1 AND template_version = $2 AND stage_id = $3`,
      [templateId, templateVersion, stageId],
    );
    const row = rows[0];
    return row === undefined ? undefined : rowToBinding(row);
  }

  async listByTemplate(templateId: string, templateVersion: string): Promise<GateProfileBinding[]> {
    const { rows } = await this.pool.query<GateProfileBindingRow>(
      `SELECT template_id, template_version, stage_id, profile_id, profile_version
       FROM gate_profile_binding
       WHERE template_id = $1 AND template_version = $2`,
      [templateId, templateVersion],
    );
    return rows.map((row) => rowToBinding(row));
  }

  async delete(templateId: string, templateVersion: string, stageId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM gate_profile_binding
       WHERE template_id = $1 AND template_version = $2 AND stage_id = $3`,
      [templateId, templateVersion, stageId],
    );
  }
}
