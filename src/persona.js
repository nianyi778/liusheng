// 用大模型从聊天记录建模「TA」，并驱动带真实记忆的对话
import { complete } from './llm.js';
import { retrieve } from './memory.js';
import { factsBlock } from './facts.js';
import * as store from './store.js';

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 渲染成给模型看的对话文本（带说话人，按行截断不切碎说话人标注）
function renderTranscript(messages, maxChars = 60000) {
  const lines = [];
  for (const m of messages) {
    if (!m.text) continue;
    const who = m.sender ? m.sender : (m.origin === 5 ? '接待方' : '·');
    lines.push(`${who}: ${m.text}`);
  }
  let text = lines.join('\n');
  if (text.length > maxChars) {
    text = text.slice(-maxChars);
    const nl = text.indexOf('\n'); // 丢掉被切碎的首行，避免出现残缺的说话人标签
    text = '（较早的记录已省略）\n' + (nl >= 0 ? text.slice(nl + 1) : text);
  }
  return text;
}

// 稳妥抠出第一个 JSON（容忍尾逗号；自建模型常见非严格 JSON）
function extractJSON(str) {
  const start = str.indexOf('{');
  if (start < 0) throw new Error('模型没有返回 JSON（可能被安全策略拒绝或输出为空）');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
    else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return JSON.parse(str.slice(start, i + 1).replace(/,(\s*[}\]])/g, '$1')); }
  }
  throw new Error('JSON 不完整（可能被 max_tokens 截断）');
}

/**
 * 建模：从聊天记录提炼「TA」
 */
export async function buildPersona(messages, target = null) {
  const transcript = renderTranscript(messages);
  const targetLine = target
    ? `请复刻这段对话里名为「${target}」的这个人。`
    : `请复刻这段对话里"被思念的那一方"——通常是话较多、被对方关心或牵挂的那个人；分不清就选不是记录导出者本人的那一位。`;

  const system = `你是「留声」的人物建模引擎。从真实微信聊天记录里还原出其中一个人，产出可直接驱动"扮演这个人"的资料。

铁律：
- 只用记录里真实出现过的信息，绝不编造 TA 没表现过的经历、设定或情感。
- 精准抓语言指纹：口头禅、语气词（呀/啦/嘛/哦）、标点与表情习惯、对对方的称呼、常聊话题、性格、关心/撒娇/安慰/吵架时的说话方式。
- sample_lines 要摘 TA 真实说过、最能代表其语气的原句（用于对话时给弱模型做 few-shot，很重要，尽量多摘、原汁原味）。
- system_prompt 让扮演者以第一人称"就是 TA 本人"回复，像发微信——短句口语、可分多条、符合 TA 的节奏，不像客服或 AI。

只输出一个 JSON，不要多余文字：
{
  "name": "称呼/名字",
  "relationship": "TA 和对方的关系",
  "summary": "150字左右人物画像",
  "speech_style": ["语言习惯要点，5-8条"],
  "pet_names": ["TA 对对方的称呼"],
  "topics": ["常聊/在意的话题"],
  "sample_lines": ["8-15句 TA 真实说过的原话，覆盖不同情绪"],
  "fidelity_note": "诚实说明能还原哪些、哪些易露馅",
  "system_prompt": "角色扮演 system prompt（第一人称设定 TA，含语气、称呼、边界）"
}`;

  const run = () => complete({
    profile: 'LLM_MODELING', system,
    messages: [{ role: 'user', content: `${targetLine}\n\n=== 聊天记录 ===\n${transcript}` }],
    maxTokens: 4000,
  });

  let persona;
  try { persona = extractJSON(await run()); }
  catch (e1) { try { persona = extractJSON(await run()); } catch (e2) { throw new Error(`建模输出解析失败：${e2.message}`); } }

  if (!persona.system_prompt || persona.system_prompt.length < 30) throw new Error('建模没产出有效的 system_prompt，重试一次');
  persona._builtFrom = messages.length;
  return persona;
}

/**
 * 对话：稳定 system（人设 + few-shot，利于缓存与一致性）+ 每轮变化的记忆放进用户回合
 */
export async function chat(persona, history, userText) {
  // 稳定 system：人设 + 真实原话 few-shot + 运行规则（不随每轮抖动）
  const few = (persona.sample_lines || []).slice(0, 15).map((s) => `- ${s}`).join('\n');
  const stableSystem =
    (persona.system_prompt || '') +
    (few ? `\n\n【你（TA）真实说过的话，模仿这种语气和用词】\n${few}` : '') +
    `\n\n【运行规则】每条用户消息前会有 <ctx>…</ctx>：里面是当前时间、你们真实聊过的相关片段、以及你后来知道的关于对方的事。把它当成你本就记得的事，自然引用其中真实发生过的，但绝不照抄原文、不要提"记录/资料/背景"这些词；<ctx> 里没有的别硬编。像发微信一样回复，可以分成几条短消息（用换行分隔），别一大段。`;

  // 动态上下文（时间 + 真实记忆检索 + 长期事实），放进用户回合，避免每轮改 system 破坏缓存/一致性
  const recentUser = history.filter((h) => h.role === 'user').slice(-2).map((h) => h.content).join(' ');
  const mem = retrieve(store.getMessages(), `${userText} ${recentUser}`, 6);
  let memLines = mem.map((x) => `${x.sender ? x.sender + '：' : ''}${x.text}`).join('\n');
  if (memLines.length > 2000) memLines = memLines.slice(-2000);
  const now = new Date();
  const timeStr = `现在 ${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${WEEK[now.getDay()]} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const ctx = `<ctx>\n${timeStr}` +
    (memLines ? `\n【你们真实聊过的相关片段】\n${memLines}` : '') +
    factsBlock(`${userText} ${recentUser}`) +
    `\n</ctx>\n`;

  const messages = [
    ...history.slice(-40).map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: ctx + userText },
  ];
  const reply = await complete({ profile: 'LLM_CHAT', system: stableSystem, messages, maxTokens: 800 });
  return reply.trim();
}
