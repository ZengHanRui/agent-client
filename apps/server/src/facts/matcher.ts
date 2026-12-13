/** 命中阈值。宁可不命中也不误命中：低于此分一律走 LLM。 */
export const MATCH_THRESHOLD = 0.72;

const STOP_WORDS = new Set([
  '的', '了', '吗', '呢', '啊', '吧', '是', '在', '我', '你', '他', '请', '帮', '帮我',
  '一下', '一个', '这个', '那个', '什么', '怎么', '如何', '可以', '能否', '谢谢',
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'to', 'of', 'for', 'and', 'or',
  'please', 'can', 'you', 'what', 'how', 'do', 'does', 'did', 'my', 'me',
]);

/** 全角转半角 + 小写 + 去标点 + 去停用词 + 合并空白。 */
export function normalizeText(input: string): string {
  let text = input
    .replace(/[\uFF01-\uFF5E]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/\u3000/g, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const word of STOP_WORDS) {
    if (/^[a-z]+$/.test(word)) {
      text = text.replace(new RegExp(`\\b${word}\\b`, 'g'), ' ');
    } else {
      text = text.split(word).join(' ');
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** 英文按词、中文按 2-gram 提取关键词；短词丢弃以抑制噪声。 */
export function keywordsOf(input: string): string[] {
  const normalized = normalizeText(input);
  const out = new Set<string>();
  for (const token of normalized.split(/\s+/)) {
    if (!token) continue;
    if (/^[a-z0-9_]+$/.test(token)) {
      if (token.length >= 2) out.add(token);
      continue;
    }
    // 中文（或混排）按 2-gram
    const chars = [...token];
    if (chars.length === 1) {
      const single = chars[0] ?? '';
      if (single) out.add(single);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      const a = chars[i] ?? '';
      const b = chars[i + 1] ?? '';
      if (a && b) out.add(a + b);
    }
  }
  return [...out];
}

function jaccard(a: Set<string>, b: Set<string>): { score: number; overlap: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, overlap: 0 };
  let overlap = 0;
  for (const item of a) if (b.has(item)) overlap += 1;
  return {
    score: overlap / (a.size + b.size - overlap),
    overlap,
  };
}

export interface MatchResult {
  score: number;
  matchType: 'exact' | 'keyword' | 'fuzzy';
}

/**
 * 单条候选打分。返回 null 表示不命中。
 * 守门：查询太短不命中；关键词交集不足 2 不命中；包含关系也要求高相似度。
 */
export function scoreMatch(
  query: string,
  factQuestion: string,
  factKeywords: string[],
): MatchResult | null {
  const q = normalizeText(query);
  const f = normalizeText(factQuestion);
  if (q.length < 4 || f.length < 4) return null;
  if (q === f) return { score: 1, matchType: 'exact' };

  const qk = new Set(keywordsOf(query));
  const fk = new Set(factKeywords.length > 0 ? factKeywords : keywordsOf(factQuestion));
  const { score, overlap } = jaccard(qk, fk);
  if (score < MATCH_THRESHOLD || overlap < 2) return null;

  const contains = q.includes(f) || f.includes(q);
  if (contains && score >= 0.85) return { score, matchType: 'fuzzy' };
  return { score, matchType: 'keyword' };
}

/** 粗略估算「省下的 token」：按字符 / 4 估算，仅用于展示，不用于计费。 */
export function estimateSavedTokens(answer: string, question: string): number {
  return Math.max(1, Math.round((answer.length + question.length) / 4));
}
