/**
 * 团队可写追加检查项（ADR-014 D3-3）。
 *
 * 团队以 `team:<name>` 为 hook id 注册自定义检查脚本，并经 StageConfig.postHooks（或
 * prevHooks）声明启用。脚本在一次性临时沙箱中执行：
 *   - 隔离：独立临时目录（materials/ 只读 + work/ 只读），最小环境变量，不接触仓库工作区；
 *   - 只读：沙箱内文件 0o444、目录 0o555，脚本无法改写输入，也无法落盘到工作区；
 *   - 超时：默认 5s、上限 30s，到点杀进程组（detached + SIGKILL）；
 *   - 只出 finding：脚本退出码 0 → 无 finding；非 0 / 超时 / stdout+stderr 非空行 → findings。
 *     hook 自身恒 ok=true、violations=[]，是否阻断由编排层按 gateMode 决定
 *     （audit-only 只记 flag，其余档位按阻断采纳）。
 *
 * 脚本可读输入：环境变量 DLC_MATERIALS 指向只读 materials.json，内容
 * `{ stageId, artifacts: string[], source: string | null }`。
 * 边界说明：这是进程级 + 只读目录级隔离，不是容器/内核级沙箱（不阻止脚本经网络或绝对路径
 * 访问宿主机可读文件）；需要强隔离时把 command 换成容器执行器即可，接口不变。
 */
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { InMemoryHookRuntime } from './hook-runtime.js';
import type { StageHookLike } from './hook-runtime.js';

export type TeamCheckRuntime = 'node' | 'python' | 'shell';

export interface TeamCheckDefinition {
  /** hook id，必须以 `team:` 开头（例如 team:changelog-required）。 */
  id: string;
  /** 适用阶段（如 develop），'*' 表示任意阶段。 */
  stageId: string;
  runtime: TeamCheckRuntime;
  /** 脚本源码（node 为 ESM .mjs；python 为 .py；shell 为 sh）。 */
  script: string;
  /** 超时毫秒，默认 5000，范围 100..30000。 */
  timeoutMs?: number;
  /** 挂在产物前还是产物后，默认 post。 */
  phase?: 'pre' | 'post';
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface TeamCheckSandboxResult {
  findings: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_FINDINGS = 20;
const MAX_FINDING_CHARS = 300;
const TEAM_CHECK_ID_RE = /^team:[a-z0-9][a-z0-9._-]*$/;

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** 校验并规范化团队检查项输入。 */
export function validateTeamCheckDefinition(input: unknown): TeamCheckDefinition {
  if (input === null || typeof input !== 'object') throw badRequest('请求体必须为对象');
  const body = input as Record<string, unknown>;
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!TEAM_CHECK_ID_RE.test(id)) {
    throw badRequest("id 必须以 'team:' 开头，且仅含小写字母/数字/._-（例如 team:changelog-required）");
  }
  const stageId = typeof body.stageId === 'string' ? body.stageId.trim() : '';
  if (stageId === '') throw badRequest('stageId 必填（阶段 id 或 *）');
  const runtime = body.runtime;
  if (runtime !== 'node' && runtime !== 'python' && runtime !== 'shell') {
    throw badRequest("runtime 只能是 'node' / 'python' / 'shell'");
  }
  const script = typeof body.script === 'string' ? body.script : '';
  if (script.trim() === '') throw badRequest('script 必填');
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (body.timeoutMs !== undefined) {
    if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs)) {
      throw badRequest('timeoutMs 必须是数字');
    }
    timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(100, Math.floor(body.timeoutMs)));
  }
  const phase = body.phase === 'pre' ? 'pre' : 'post';
  const description = typeof body.description === 'string' ? body.description : undefined;
  return { id, stageId, runtime, script, timeoutMs, phase, ...(description ? { description } : {}) };
}

function runtimeCommand(runtime: TeamCheckRuntime, scriptPath: string): { command: string; args: string[] } {
  if (runtime === 'node') return { command: process.execPath, args: [scriptPath] };
  if (runtime === 'python') return { command: 'python3', args: [scriptPath] };
  return { command: '/bin/sh', args: [scriptPath] };
}

function scriptFileName(runtime: TeamCheckRuntime): string {
  if (runtime === 'node') return 'check.mjs';
  if (runtime === 'python') return 'check.py';
  return 'check.sh';
}

/**
 * 在一次性只读沙箱中执行团队检查脚本。永不对非法输入抛错：执行失败/超时都转成 finding。
 */
export async function runTeamCheckInSandbox(
  def: TeamCheckDefinition,
  input: { stageId: string; artifacts: string[]; source?: string },
): Promise<TeamCheckSandboxResult> {
  const started = Date.now();
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(100, def.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const sandboxDir = await mkdtemp(path.join(os.tmpdir(), 'dlc-teamcheck-'));
  const inputDir = path.join(sandboxDir, 'materials');
  const workDir = path.join(sandboxDir, 'work');
  try {
    await mkdir(inputDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const materialsPath = path.join(inputDir, 'materials.json');
    await writeFile(
      materialsPath,
      JSON.stringify({ stageId: input.stageId, artifacts: input.artifacts, source: input.source ?? null }),
      'utf8',
    );
    const scriptPath = path.join(sandboxDir, scriptFileName(def.runtime));
    await writeFile(scriptPath, def.script, 'utf8');
    // 只读：文件不可改，目录不可增删（脚本只能读 materials / 写 stdout）。
    await chmod(materialsPath, 0o444);
    await chmod(scriptPath, 0o444);
    await chmod(inputDir, 0o555);
    await chmod(workDir, 0o555);
    await chmod(sandboxDir, 0o555);

    const { command, args } = runtimeCommand(def.runtime, scriptPath);
    const outcome = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      spawnError?: Error;
    }>((resolve) => {
      const child = spawn(command, args, {
        cwd: workDir,
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: workDir,
          LANG: 'C.UTF-8',
          DLC_STAGE_ID: input.stageId,
          DLC_MATERIALS: materialsPath,
          DLC_SANDBOX: sandboxDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* 进程已退出 */
          }
        }
      }, timeoutMs);
      const finish = (result: {
        code: number | null;
        signal: NodeJS.Signals | null;
        spawnError?: Error;
      }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...result, stdout, stderr, timedOut });
      };
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
      });
      child.on('error', (err) => finish({ code: null, signal: null, spawnError: err }));
      child.on('close', (code, signal) => finish({ code, signal }));
    });

    const findings: string[] = [];
    const pushFinding = (raw: string): void => {
      if (findings.length >= MAX_FINDINGS) return;
      const line = raw.trim();
      if (line === '') return;
      const clipped = line.length > MAX_FINDING_CHARS ? `${line.slice(0, MAX_FINDING_CHARS)}…` : line;
      findings.push(clipped.startsWith(`${def.id}:`) ? clipped : `${def.id}: ${clipped}`);
    };
    if (outcome.spawnError !== undefined) {
      pushFinding(`脚本启动失败: ${outcome.spawnError.message}`);
    } else if (outcome.timedOut) {
      pushFinding(`执行超时（>${timeoutMs}ms），已终止`);
      for (const line of outcome.stdout.split('\n')) pushFinding(line);
      for (const line of outcome.stderr.split('\n')) pushFinding(line);
    } else if (outcome.code !== 0) {
      const lines = [...outcome.stdout.split('\n'), ...outcome.stderr.split('\n')].filter((l) => l.trim() !== '');
      for (const line of lines) pushFinding(line);
      if (lines.length === 0) {
        pushFinding(`脚本退出码 ${outcome.code ?? 'null'}（signal=${outcome.signal ?? '-'}）`);
      }
    }
    return { findings, exitCode: outcome.code, timedOut: outcome.timedOut, durationMs: Date.now() - started };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { findings: [`${def.id}: 沙箱准备失败: ${message}`], exitCode: null, timedOut: false, durationMs: Date.now() - started };
  } finally {
    try {
      await chmod(sandboxDir, 0o700);
      await chmod(inputDir, 0o700);
      await chmod(workDir, 0o700);
      await rm(sandboxDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不覆盖主结果 */
    }
  }
}

/**
 * 团队检查项注册表：保存即把对应 hook 注册/替换到 HookRuntime（id=`team:*`），删除即注销。
 * 存储为内存 Map（MVP；重启不持久，与 prompt-library 内存模式同口径）。
 */
export class TeamCheckService {
  private readonly definitions = new Map<string, TeamCheckDefinition>();

  constructor(private readonly hookRuntime: InMemoryHookRuntime) {}

  list(): TeamCheckDefinition[] {
    return [...this.definitions.values()];
  }

  get(id: string): TeamCheckDefinition | undefined {
    return this.definitions.get(id);
  }

  save(input: unknown): TeamCheckDefinition {
    const parsed = validateTeamCheckDefinition(input);
    const now = new Date().toISOString();
    const existing = this.definitions.get(parsed.id);
    const def: TeamCheckDefinition = {
      ...parsed,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.definitions.set(def.id, def);
    const hook: StageHookLike = {
      id: def.id,
      phase: def.phase ?? 'post',
      run: async ({ stageId, artifacts, source }) => {
        if (def.stageId !== '*' && def.stageId !== stageId) {
          return { ok: true, violations: [] };
        }
        const result = await runTeamCheckInSandbox(def, { stageId, artifacts, source });
        // 恒不直接阻断：findings 交编排层按 gateMode 采纳（audit-only 只记 flag）。
        return { ok: true, violations: [], findings: result.findings };
      },
    };
    this.hookRuntime.registerOrReplace(hook);
    return def;
  }

  remove(id: string): boolean {
    const existed = this.definitions.delete(id);
    this.hookRuntime.unregister(id);
    return existed;
  }
}