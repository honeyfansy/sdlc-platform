/**
 * @dlc/knowledge-base — 本地确定性语义近似（MVP 检索增强，WBS #8）。
 *
 * 真实 embedding / 向量检索（接向量库，如 pgvector / Qdrant）留集成阶段 ——
 * 本模块是不引外部 embedding 服务的轻量近似：
 *   词干化（英文，light stem）+ 同义词表（中英混排，按领域）+ TF-IDF 余弦相似度。
 *
 * 设计取舍（MVP）：
 *  - CJK 不做分词：按「单字 + 相邻双字 bigram」切分（无需引入分词器）；
 *  - 英文仅去常见词尾（ing/ed/s/ly），不做全量词形还原；
 *  - 同义词组内互相展开（改签↔变更↔change↔reschedule…），展开后按组碰撞计分；
 *  - 全部为纯函数、确定性：同输入恒同输出，可单测、可回归、可离线复算。
 * 已知限制（可接受的近似代价）：复数-动名词（bookings vs booking）、带连字符英文
 * （check-in）等形态不保证互命中；集成阶段换真实向量检索后由 embedding 语义兜底。
 */
export interface SemanticDoc {
  title: string;
  content: string;
  tags: string[];
}

// ===========================================================================
// 词干化 + 分词
// ===========================================================================

const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;

/** 英文 light stem：去常见词尾（ing/ed/s/ly），保留词干 ≥ 3 字符。 */
function stem(word: string): string {
  if (word.length <= 4) return word;
  if (word.endsWith('ing')) return word.slice(0, -3);
  if (word.endsWith('ed')) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1);
  if (word.endsWith('ly')) return word.slice(0, -2);
  return word;
}

/**
 * 分词：CJK 连续段 → 相邻双字 bigram（长度 1 的孤字按单字保留，避免丢查询词）；
 * Latin → 小写单词（词干化）。空串 / 纯空白 → []。
 * 注意：CJK 只出 bigram（不出单字）——单字在跨词场景过于常见（如「行」），
 * 会引入大量假阳性；单个汉字的检索命中质量留集成阶段由 embedding 语义兜底。
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const cjkRuns: string[] = [];
  const rest = text.toLowerCase().replace(CJK_RUN_RE, (m) => {
    cjkRuns.push(m);
    return ' ';
  });
  for (const run of cjkRuns) {
    const chars = [...run];
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) tokens.push(chars[i]! + chars[i + 1]!);
  }
  for (const m of rest.matchAll(/[a-z0-9]+/g)) {
    tokens.push(stem(m[0]));
  }
  return tokens;
}

// ===========================================================================
// 同义词表（按领域；加词只影响近似质量，不改接口）
// ===========================================================================

const SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['改签', '变更', 'change', 'reschedule', 'rebooking'],
  ['退票', '退款', 'refund', 'reimburse'],
  ['机票', '航班', 'flight', 'ticket', 'airline'],
  ['酒店', '住宿', 'hotel', 'lodging', 'accommodation'],
  ['入住', 'checkin'],
  ['预订', '预定', 'booking', 'reservation', 'book'],
  ['取消', 'cancel', 'cancellation'],
  ['延误', '延迟', 'delay'],
  ['登机', 'boarding'],
  ['行李', 'luggage', 'baggage'],
];

/** token（词干化后）→ 同义词组全集（含自身）；不在任何组的 token 展开为自身。 */
const SYNONYM_LOOKUP = new Map<string, Set<string>>();
for (const group of SYNONYM_GROUPS) {
  const keys = group.map((t) => stem(t.toLowerCase()));
  for (const key of keys) {
    let set = SYNONYM_LOOKUP.get(key);
    if (set === undefined) {
      set = new Set<string>();
      SYNONYM_LOOKUP.set(key, set);
    }
    for (const k of keys) set.add(k);
  }
}

function expandToken(token: string): Set<string> {
  return SYNONYM_LOOKUP.get(token) ?? new Set([token]);
}

// ===========================================================================
// TF-IDF 余弦相似度排名
// ===========================================================================

/**
 * 语义近似排名：按 TF-IDF 余弦相似度（query vs doc）降序返回相关条目。
 *  - 文档词频加权：title/tags ×2、content ×1（标题/标签命中比正文更相关）；
 *  - 同义词展开后计分（同组 token 碰撞即相关）；
 *  - 相似度 ≤ 0 的条目不返回；空 query / 空语料 → []。
 * 排序稳定：同分保持语料传入顺序（依赖 Array.prototype.sort 稳定性）。
 */
export function rankSemantic<T extends SemanticDoc>(query: string, docs: readonly T[]): T[] {
  const queryTokens = tokenize(query).flatMap((t) => [...expandToken(t)]);
  if (queryTokens.length === 0 || docs.length === 0) return [];

  // 文档词频（展开同义词后计数，按字段加权）
  const docTfs: Array<{ doc: T; tf: Map<string, number>; total: number }> = docs.map((doc) => {
    const tf = new Map<string, number>();
    const add = (token: string, boost: number) => {
      for (let i = 0; i < boost; i++) tf.set(token, (tf.get(token) ?? 0) + 1);
    };
    const weighted = (text: string, boost: number) => {
      for (const t of tokenize(text)) {
        for (const e of expandToken(t)) add(e, boost);
      }
    };
    weighted(doc.title, 2);
    weighted(doc.content, 1);
    weighted(doc.tags.join(' '), 2);
    let total = 0;
    for (const v of tf.values()) total += v;
    return { doc, tf, total };
  });

  // 文档频率（出现在多少个条目里）→ IDF（平滑，避免 df=0 除零）
  const df = new Map<string, number>();
  for (const { tf } of docTfs) {
    for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const N = docTfs.length;
  const idf = (token: string): number => Math.log((N + 1) / ((df.get(token) ?? 0) + 1)) + 1;

  // query 向量（tf 归一化 + idf）
  const qCount = new Map<string, number>();
  for (const t of queryTokens) qCount.set(t, (qCount.get(t) ?? 0) + 1);
  const qTotal = queryTokens.length;
  const qVec = new Map<string, number>();
  for (const [t, c] of qCount) qVec.set(t, (c / qTotal) * idf(t));
  const qNorm = Math.sqrt([...qVec.values()].reduce((acc, v) => acc + v * v, 0));
  if (qNorm === 0) return [];

  // 余弦相似度
  const scored: Array<{ doc: T; score: number }> = [];
  for (const { doc, tf, total } of docTfs) {
    if (total === 0) continue;
    let dot = 0;
    let dNorm = 0;
    for (const [t, c] of tf) {
      const w = (c / total) * idf(t);
      dNorm += w * w;
      const qw = qVec.get(t);
      if (qw !== undefined) dot += w * qw;
    }
    if (dNorm === 0) continue;
    const score = dot / (qNorm * Math.sqrt(dNorm));
    if (score > 0) scored.push({ doc, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.doc);
}
