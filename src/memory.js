// 情景记忆检索：把「真实聊天记录」当作 TA 的回忆库
// 用中文 bigram + IDF 加权（压掉高频虚词二元组），修正短消息偏置。零外部依赖。
function bigrams(s) {
  const t = String(s || '').replace(/\s+/g, '');
  const g = [];
  for (let i = 0; i < t.length - 1; i++) g.push(t.slice(i, i + 2));
  if (t.length === 1) g.push(t);
  return g;
}

// 纯占位符（[图片]/[语音]/[视频]/[文件]/[event]）跳过；但 '[捂脸]哈哈' 这种带内容的保留
const isPlaceholder = (txt) => /^\[[^\]]+\]$/.test(String(txt || '').trim());

let cache = { n: -1, idf: null };
function buildIdf(records) {
  if (cache.n === records.length) return cache.idf;
  const df = new Map();
  for (const m of records) {
    if (!m.text || isPlaceholder(m.text)) continue;
    for (const g of new Set(bigrams(m.text))) df.set(g, (df.get(g) || 0) + 1);
  }
  const N = records.length || 1;
  const idf = new Map();
  for (const [g, d] of df) idf.set(g, Math.log(1 + N / d)); // 越常见权重越低
  cache = { n: records.length, idf };
  return idf;
}

/**
 * 检索与当前话最相关的真实片段（带上下文），供 TA 自然回忆
 * @param {Array} records
 * @param {string} query
 * @param {number} k
 */
export function retrieve(records, query, k = 6) {
  if (!records?.length) return [];
  const idf = buildIdf(records);
  const qb = new Set(bigrams(query));
  if (!qb.size) return [];

  const scored = [];
  records.forEach((m, idx) => {
    if (!m.text || isPlaceholder(m.text)) return;
    const g = bigrams(m.text);
    if (!g.length) return;
    const seen = new Set();
    let score = 0;
    for (const x of g) {
      if (qb.has(x) && !seen.has(x)) { seen.add(x); score += (idf.get(x) || 0.2); }
    }
    // 轻度长度归一（sqrt 而非线性），既不过度奖励短句，也不埋没信息量大的长句
    if (score > 0) scored.push({ idx, score: score / Math.sqrt(g.length + 4) });
  });
  if (!scored.length) return [];
  scored.sort((a, b) => b.score - a.score);

  const picked = new Map();
  for (const s of scored.slice(0, k)) {
    for (let j = Math.max(0, s.idx - 1); j <= Math.min(records.length - 1, s.idx + 1); j++) {
      const r = records[j];
      if (r.text && !isPlaceholder(r.text)) picked.set(j, { sender: r.sender || null, text: r.text });
    }
  }
  return [...picked.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
}
