// 极简 JSON 文件存储（MVP）——原子写 + 损坏不静默，保护不可再生的聊天记录
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const f = (name) => path.join(DATA_DIR, name);

function readJSON(name, fallback) {
  let raw;
  try { raw = fs.readFileSync(f(name), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } // 只有"文件不存在"才回退
  try { return JSON.parse(raw); }
  catch (e) {
    // 解析失败：备份损坏文件并大声报错，绝不静默当空数组（否则下一次写入会清零历史）
    const bak = f(`${name}.corrupt.${Date.now()}`);
    try { fs.copyFileSync(f(name), bak); } catch {}
    throw new Error(`${name} 损坏，已备份到 ${bak}：${e.message}`);
  }
}

function writeJSON(name, data) {
  const tmp = f(`${name}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f(name)); // 同目录 rename 原子替换
}

// ---- sync_msg 游标（按 open_kfid 存）----
export function getCursor(openKfId) {
  return (readJSON('cursors.json', {}))[openKfId] || '';
}
export function setCursor(openKfId, cursor) {
  if (cursor == null || cursor === '') return; // 企微没返回 next_cursor 时别把游标清零，否则下次全量重拉
  const c = readJSON('cursors.json', {});
  c[openKfId] = cursor;
  writeJSON('cursors.json', c);
}

// 去重键：合并转发按「内容身份」(时间+发言人+文本)，直接消息按 msgid+序号。
// 用纯函数从内容算键，seen 也用它重算 → 不受历史 _key 格式影响，新旧数据统一去重。
function dedupKey(m) {
  return m.kind === 'merged_item'
    ? `c|${m.ts || ''}|${m.sender || ''}|${(m.text || '').slice(0, 60)}`
    : (m.msgid ? `${m.msgid}#${m._idx ?? 0}` : `${m.ts || ''}#${m._idx ?? ''}#${(m.text || '').slice(0, 30)}`);
}

// ---- 采集到的消息（内容级去重 + 读取时按时间线排序）----
export function appendMessages(msgs) {
  const all = readJSON('messages.json', []);
  const seen = new Set(all.map(dedupKey));
  let added = 0;
  for (const m of msgs) {
    const key = dedupKey(m);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push({ ...m, _key: key });
    added++;
  }
  if (added) writeJSON('messages.json', all);
  return { added, total: all.length };
}
// 读取时按真实 send_time 排序 → 无论分几次、什么顺序转，都拼成正确时间线
export function getMessages() {
  return readJSON('messages.json', []).sort((a, b) => (a.ts || 0) - (b.ts || 0));
}

// 重置：只清 persona / 对话 / 抽取事实；原始聊天记录不可再生，绝不在此删除
export function resetPersona() {
  for (const n of ['persona.json', 'chat.json', 'facts.json']) {
    try { fs.unlinkSync(f(n)); } catch {}
  }
}
// 真要连原始记录一起清（危险操作，前端需二次确认）
export function wipeAll() {
  for (const n of ['messages.json', 'cursors.json', 'persona.json', 'chat.json', 'facts.json']) {
    try { fs.unlinkSync(f(n)); } catch {}
  }
}

// 从记录里检测出现过的说话人（让用户选"复刻谁"）
export function getSpeakers() {
  const counts = {};
  for (const m of getMessages()) {
    if (m.sender) counts[m.sender] = (counts[m.sender] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, count: n }));
}

// ---- 人物 persona ----
export function getPersona() { return readJSON('persona.json', null); }
export function setPersona(p) { writeJSON('persona.json', p); }

// ---- 对话历史 ----
export function getChat() { return readJSON('chat.json', []); }
export function setChat(h) { writeJSON('chat.json', h); }

// ---- 长期事实（ADD-only，抄 mem0 v3 思路，见 facts.js）----
export function getFacts() { return readJSON('facts.json', { facts: [], lastTurn: 0 }); }
export function setFacts(v) { writeJSON('facts.json', v); }
