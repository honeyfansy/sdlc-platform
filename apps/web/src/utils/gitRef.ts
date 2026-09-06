/**
 * git 产物引用（GitRef）前端工具：从 repo + commitSha 推导 GitLab commit 网页地址。
 *
 * 后端 git-ref 契约的 webUrl 为可选（侧车不填），前端在无配置前提下尽量推导：
 *   - scp-like `git@host:group/proj.git`        → http://{host}/{group/proj}/-/commit/{sha}
 *   - `ssh://git@host[:port]/group/proj(.git)`  → http://{host}/{group/proj}/-/commit/{sha}
 *   - `http(s)://host/group/proj(.git)`         → 同源 http(s)://{host}/{group/proj}/-/commit/{sha}
 * 推导失败 / 仓库非 GitLab 形态（本地路径、file://）→ 返回 undefined（只展示文本，不给外链）。
 *
 * ADR-002 行动 10（webUrl 推导基址配置化）：测试代码进独立测试仓，可能落在不同的
 * GitLab 实例/组 —— clone 串里的 host 未必是浏览器可直达的 GitLab web 基址（内网
 * 别名、http/https 差异等）。为此支持构建期注入的「按 clone host 的基址覆盖表」
 * （.umirc.ts 读环境变量 DLC_GIT_WEB_BASE → define 注入为 __DLC_GIT_WEB_BASE__，
 * 见 .umirc.ts 注释）。命中 → 用配置的 origin 替换推导出的 scheme://host；未命中 /
 * 未配置 → 维持上述 repo host 推导（develop 等存量行为零回归）。
 * 后端已回填 webUrl 时永远最优先（见 deriveCommitUrl），本配置不干预该优先级。
 */

// 构建期注入的基址覆盖表原始串（webpack DefinePlugin 文本替换）。
// 属模块级 ambient 声明：仅本文件读取；直接脱离 umi 构建运行（如 node 直跑）时
// 若未预置同名全局，typeof 守卫会安全回退为「未配置」，不会抛 ReferenceError。
declare const __DLC_GIT_WEB_BASE__: string;

/** 展示用短 SHA（前端 git 惯例：8 位足够区分，GitLab 亦显示 8 位）。 */
export function shortSha(sha: string): string {
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

/** 去掉 .git 尾缀（GitLab 网页路径不带 .git）。 */
function stripGitSuffix(p: string): string {
  return p.endsWith('.git') ? p.slice(0, -4) : p;
}

/** 归一化 path 尾斜杠后返回 {host, scheme, path}；非可推导形态 → null。 */
function parseRepo(
  repo: string,
): { host: string; scheme: string; path: string } | null {
  const r = repo.trim();
  if (!r) return null;
  // http(s)://host[:port]/group/proj.git
  let m = /^(https?):\/\/([^/]+)\/(.+)$/.exec(r);
  if (m) {
    return {
      host: m[2],
      scheme: m[1],
      path: stripGitSuffix(m[3].replace(/\/+$/, '')),
    };
  }
  // scp-like：git@host:group/proj.git（或 user@host:...）；host 段不能含 '/' 或 ':'。
  // 路径以 '/' 开头（如 ssh://… 的剩余段、绝对路径本地仓）不是 scp 相对路径形态，
  // 须放行给下面 ssh:// 分支 / 判为不可推导，否则会误吞 ssh:// 串。
  m = /^(?:[^@/]+@)?([^:/]+):([^ ]+)$/.exec(r);
  if (m && !r.startsWith('file://') && !m[2].startsWith('/')) {
    const path = stripGitSuffix(m[2].replace(/\/+$/, ''));
    if (!path) return null;
    return { host: m[1], scheme: 'http', path };
  }
  // ssh://git@host[:port]/group/proj.git
  m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(r);
  if (m) {
    return {
      host: m[1],
      scheme: 'http',
      path: stripGitSuffix(m[2].replace(/\/+$/, '')),
    };
  }
  return null;
}

// ===========================================================================
// webUrl 推导基址覆盖表（ADR-002 行动 10）
// ===========================================================================

/** 每 clone host 的推导基址覆盖：{ [host 小写]: GitLab web origin }。 */
type GitWebBaseOverrideTable = Readonly<Record<string, string>>;

const EMPTY_GIT_WEB_BASE: GitWebBaseOverrideTable = Object.freeze({});

/**
 * 校验并规范化 web 基址：仅接受浏览器可直达的 GitLab origin
 * （http(s)://host[:port]，不带路径），trim 并去尾斜杠；不合法 → null。
 */
function normalizeWebOrigin(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const origin = val.trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/\s]+$/.test(origin) ? origin : null;
}

/**
 * 解析构建期注入的 DLC_GIT_WEB_BASE（.umirc.ts define → __DLC_GIT_WEB_BASE__）。
 * - 空串 → 空表（沿用 repo host 推导，存量行为不变）；
 * - 非法 JSON / 非 JSON 对象 → 告警并回退空表（宁缺毋滥，不让配置错误弄坏外链）；
 * - 合法对象 → 逐项校验并小写化 host，丢弃不合法项。
 */
function parseGitWebBaseOverrides(raw: string): GitWebBaseOverrideTable {
  const json = raw.trim();
  if (json === '') return EMPTY_GIT_WEB_BASE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    console.warn(
      '[gitRef] DLC_GIT_WEB_BASE 不是合法 JSON，已忽略（回退 repo host 推导）：',
      json,
    );
    return EMPTY_GIT_WEB_BASE;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.warn(
      '[gitRef] DLC_GIT_WEB_BASE 需为 JSON 对象 { "<clone host>": "<GitLab web origin>" }，已忽略：',
      json,
    );
    return EMPTY_GIT_WEB_BASE;
  }
  const table: Record<string, string> = {};
  for (const [rawHost, rawOrigin] of Object.entries(parsed)) {
    const host = rawHost.trim().toLowerCase();
    const origin = normalizeWebOrigin(rawOrigin);
    if (host !== '' && origin !== null) table[host] = origin;
  }
  return Object.freeze(table);
}

/** 推导基址覆盖表：模块首次加载时解析一次（构建期注入值恒定，无需反复解析）。 */
const gitWebBaseOverrides: GitWebBaseOverrideTable = parseGitWebBaseOverrides(
  typeof __DLC_GIT_WEB_BASE__ === 'string' ? __DLC_GIT_WEB_BASE__ : '',
);

/**
 * 推导 GitLab commit 网页地址。
 * @param repo   git 仓库地址（clone 用同一串）
 * @param sha    commit SHA（小写 hex40）
 * @param webUrl 契约自带 webUrl（存在则直接返回，优先于推导与基址配置）
 */
export function deriveCommitUrl(
  repo: string,
  sha: string,
  webUrl?: string,
): string | undefined {
  if (webUrl && webUrl.trim().length > 0) return webUrl;
  const parsed = parseRepo(repo);
  if (parsed === null || !parsed.path) return undefined;
  // ADR-002 行动 10：命中构建期基址覆盖（按 clone host 匹配）则整段替换 origin；
  // 否则沿用 repo host 推导（存量缺省行为，develop 等场景零回归）。
  const origin =
    gitWebBaseOverrides[parsed.host.toLowerCase()] ??
    `${parsed.scheme}://${parsed.host}`;
  return `${origin}/${parsed.path}/-/commit/${sha}`;
}
