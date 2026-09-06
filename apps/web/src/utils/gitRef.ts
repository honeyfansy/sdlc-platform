/**
 * S2 git 产物引用（GitRef）前端工具：从 repo + commitSha 推导 GitLab commit 网页地址。
 *
 * 后端 git-ref 契约的 webUrl 为可选（侧车不填），前端在无配置前提下尽量推导：
 *   - scp-like `git@host:group/proj.git`        → http://{host}/{group/proj}/-/commit/{sha}
 *   - `ssh://git@host[:port]/group/proj(.git)`  → http://{host}/{group/proj}/-/commit/{sha}
 *   - `http(s)://host/group/proj(.git)`         → 同源 http(s)://{host}/{group/proj}/-/commit/{sha}
 * 推导失败 / 仓库非 GitLab 形态（本地路径、file://）→ 返回 undefined（只展示文本，不给外链）。
 */

/** 展示用短 SHA（前端 git 惯例：8 位足够区分，GitLab 亦显示 8 位）。 */
export function shortSha(sha: string): string {
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

/** 去掉 .git 尾缀（GitLab 网页路径不带 .git）。 */
function stripGitSuffix(p: string): string {
  return p.endsWith('.git') ? p.slice(0, -4) : p;
}

/** 归一化 path 尾斜杠后返回 {host, scheme, path}；非可推导形态 → null。 */
function parseRepo(repo: string): { host: string; scheme: string; path: string } | null {
  const r = repo.trim();
  if (!r) return null;
  // http(s)://host[:port]/group/proj.git
  let m = /^(https?):\/\/([^/]+)\/(.+)$/.exec(r);
  if (m) {
    return { host: m[2], scheme: m[1], path: stripGitSuffix(m[3].replace(/\/+$/, '')) };
  }
  // scp-like：git@host:group/proj.git（或 user@host:...）；host 段不能含 '/' 或 ':'
  m = /^(?:[^@/]+@)?([^:/]+):([^ ]+)$/.exec(r);
  if (m && !r.startsWith('file://')) {
    const path = stripGitSuffix(m[2].replace(/\/+$/, ''));
    if (!path) return null;
    return { host: m[1], scheme: 'http', path };
  }
  // ssh://git@host[:port]/group/proj.git
  m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(r);
  if (m) {
    return { host: m[1], scheme: 'http', path: stripGitSuffix(m[2].replace(/\/+$/, '')) };
  }
  return null;
}

/**
 * 推导 GitLab commit 网页地址。
 * @param repo   git 仓库地址（clone 用同一串）
 * @param sha    commit SHA（小写 hex40）
 * @param webUrl 契约自带 webUrl（存在则直接返回，优先于推导）
 */
export function deriveCommitUrl(repo: string, sha: string, webUrl?: string): string | undefined {
  if (webUrl && webUrl.trim().length > 0) return webUrl;
  const parsed = parseRepo(repo);
  if (parsed === null || !parsed.path) return undefined;
  return `${parsed.scheme}://${parsed.host}/${parsed.path}/-/commit/${sha}`;
}
