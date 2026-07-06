// 长期事实记忆（补「网页对话说过的事聊完就忘」的缺口）
// 抄 mem0 v3：single-pass ADD-only 抽取 —— 只增不删改，规避 LLM 误删真实记忆的风险；
// 抄 ReMe：每条事实带 date + 来源，可溯源、可人工编辑。
import { complete } from './llm.js';
import { retrieve } from './memory.js';
import * as store from './store.js';

// 从新的网页对话里抽「用户透露的、值得长期记住的事」，append-only
export async function extractFacts() {
  const chat = store.getChat();
  const state = store.getFacts(); // { facts:[{text,date,sourceTurn}], lastTurn }
  const from = state.lastTurn || 0;
  const fresh = chat.slice(from);
  if (fresh.length < 4) return state; // 增量太少不抽，省 token

  const today = new Date().toISOString().slice(0, 10);
  const existing = state.facts.map((f, i) => `${i + 1}. ${f.text}`).join('\n') || '（暂无）';
  const convo = fresh.map((m) => `${m.role === 'user' ? '用户' : 'TA'}：${m.content}`).join('\n');
  const system = `你是记忆抽取器。从下面这段用户与"TA"的最新对话里，抽出【用户本人透露的、值得长期记住的事实/偏好/近况/情绪】。
规则：
- 只抽新的；"已有事实"里已有的不要重复。
- 只抽关于用户、或用户与TA关系的真实信息；不抽寒暄、不抽TA说的话、不臆测。
- 每条一句话，第三人称"用户"，简洁具体。
- 只输出 JSON：{"facts":["...","..."]}；没有新事实就 {"facts":[]}。

已有事实：
${existing}`;

  let out = [];
  try {
    const raw = await complete({ profile: 'LLM_MODELING', system, messages: [{ role: 'user', content: convo }], maxTokens: 700 });
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) out = JSON.parse(m[0].replace(/,(\s*[}\]])/g, '$1')).facts || [];
  } catch (e) { console.warn('抽取事实失败:', e.message); return state; }

  const add = out
    .filter((t) => t && typeof t === 'string' && !state.facts.some((f) => f.text === t))
    .map((t) => ({ text: t, date: today, sourceTurn: from }));
  const next = { facts: [...state.facts, ...add], lastTurn: chat.length };
  store.setFacts(next);
  if (add.length) console.log(`🧠 新增长期事实 ${add.length} 条`);
  return next;
}

// 组织进对话上下文的事实区块（少则全量，多则按当前话题检索）
export function factsBlock(query, budgetChars = 1500) {
  const { facts } = store.getFacts();
  if (!facts.length) return '';
  let picked = facts;
  if (facts.length > 12) {
    const hits = retrieve(facts.map((f) => ({ text: f.text })), query, 10);
    const set = new Set(hits.map((h) => h.text));
    picked = facts.filter((f) => set.has(f.text));
    if (!picked.length) picked = facts.slice(-8);
  }
  let block = '', used = 0;
  for (const f of picked) {
    const line = `（${f.date}）${f.text}\n`;
    if (used + line.length > budgetChars) break;
    block += line; used += line.length;
  }
  return block ? `\n\n【后来你从聊天里知道的、关于对方的事 · 自然记得，别像背资料】\n${block.trim()}` : '';
}
