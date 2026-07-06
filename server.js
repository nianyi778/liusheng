import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import nodeCrypto from 'node:crypto';
import { WecomCrypto, pickTag } from './src/wecom-crypto.js';
import * as wecom from './src/wecom.js';
import * as store from './src/store.js';
import * as persona from './src/persona.js';
import * as facts from './src/facts.js';
import { describe as llmDescribe, ready as llmReady } from './src/llm.js';

const PORT = process.env.PORT || 8787;
const CALLBACK_PATH = process.env.CALLBACK_PATH || '/callback';
const { WECOM_CORP_ID, WECOM_KF_SECRET, WECOM_TOKEN, WECOM_AES_KEY } = process.env;

const crypto = new WecomCrypto(WECOM_TOKEN, WECOM_AES_KEY, WECOM_CORP_ID);

const app = express();

// ---------- 企业微信回调 ----------

// URL 验证（GET）
app.get(CALLBACK_PATH, (req, res) => {
  const { msg_signature, timestamp, nonce } = req.query;
  // echostr 是 base64（含 +/=）。Express 的 qs 会把 '+' 解成空格弄坏它，
  // 因此从原始 query 里取，用 decodeURIComponent（不会把 + 变空格）。
  const rawQs = (req.originalUrl.split('?')[1]) || '';
  const mm = rawQs.match(/(?:^|&)echostr=([^&]*)/);
  let echoRaw = '';
  if (mm) { try { echoRaw = decodeURIComponent(mm[1]); } catch { echoRaw = mm[1]; } }
  const candidates = [...new Set([echoRaw, req.query.echostr].filter(Boolean))];
  for (const echostr of candidates) {
    try {
      const plain = crypto.verifyURL(msg_signature, timestamp, nonce, echostr);
      console.log('✅ 回调 URL 验证通过');
      return res.type('text/plain').send(plain);
    } catch { /* 换下一个候选 */ }
  }
  console.error('❌ 回调URL验证失败 ' + JSON.stringify({
    recvSig: msg_signature, ts: timestamp, nonce,
    rawEchoLen: echoRaw.length, qEchoLen: (req.query.echostr || '').length,
    expectOverRaw: candidates[0] ? crypto.sign(timestamp, nonce, candidates[0]) : null,
    corp: WECOM_CORP_ID, rawQs: rawQs.slice(0, 220),
  }));
  res.status(401).send('verify failed');
});

// 消息事件（POST）——微信客服是"事件通知 → 再 sync_msg 拉取"
// 拉取互斥：企微事件可能连续触发，串行化避免并发拉取造成 cursor 竞态
let pullChain = Promise.resolve();

app.post(CALLBACK_PATH, express.text({ type: '*/*', limit: '2mb' }), async (req, res) => {
  const { msg_signature, timestamp, nonce } = req.query;
  res.send(''); // 5 秒内先回，避免企微重试
  try {
    const xml = crypto.decryptBody(msg_signature, timestamp, nonce, req.body);
    const msgType = pickTag(xml, 'MsgType');
    const event = pickTag(xml, 'Event') || '';
    // 与 xijiao-kf 对齐：微信客服事件 Event 以 kf_ 开头（kf_msg_or_event），用前缀匹配更稳
    if (msgType === 'event' && event.startsWith('kf_')) {
      const kfToken = pickTag(xml, 'Token');
      const openKfId = pickTag(xml, 'OpenKfId');
      pullChain = pullChain
        .then(() => pullMessages(kfToken, openKfId))
        .then((r) => { lastPull = { at: Date.now(), ...r }; })
        .catch((e) => { lastPull = { at: Date.now(), error: e.message }; console.error('拉取出错:', e.message); });
    } else {
      console.log('收到非客服事件:', msgType, event);
    }
  } catch (e) {
    console.error('回调处理出错:', e.message);
  }
});

const MEDIA_DIR = path.resolve('data/media');
const RAW_DIR = path.resolve('data/raw');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(RAW_DIR, { recursive: true });
let rawSeq = 0;
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'video/mp4': 'mp4', 'audio/amr': 'amr' };

// media_id 3天过期，收到就立刻下载落盘
async function fetchMedia(at, records) {
  for (const m of records) {
    if (!m.media_id) continue;
    try {
      const { buf, contentType } = await wecom.downloadMedia(at, m.media_id);
      const ext = EXT[contentType.split(';')[0]] || 'bin';
      const name = `${m.msgid}_${m._idx}.${ext}`;
      fs.writeFileSync(path.join(MEDIA_DIR, name), buf);
      m.file = name;
      m.text = `${m.text} (已保存:${name})`;
    } catch (e) {
      console.warn(`media ${m.media_id} 下载失败:`, e.message);
    }
  }
}

let lastPull = null; // 供前端观测最近一次拉取结果（成功/失败）

async function pullMessages(kfToken, openKfId) {
  const at = await wecom.getAccessToken(WECOM_CORP_ID, WECOM_KF_SECRET);
  let cursor = store.getCursor(openKfId);
  let hasMore = true, rounds = 0, added = 0;
  while (hasMore) {
    const r = await wecom.syncKfMsg(at, { cursor, kfToken, openKfId });
    // 原始报文落盘：merged_msg 真机结构未验证，留底以便解析错了能对着修
    try { fs.writeFileSync(path.join(RAW_DIR, `${Date.now()}_${rawSeq++}.json`), JSON.stringify(r, null, 2)); } catch {}
    const norm = (r.msg_list || []).flatMap((m) => wecom.normalizeKfMsg(m));
    await fetchMedia(at, norm);
    added += store.appendMessages(norm).added;
    cursor = r.next_cursor;
    store.setCursor(openKfId, cursor); // 空 cursor 会被 store 忽略，防止归零重拉
    hasMore = r.has_more === 1 || r.has_more === true;
    if (++rounds > 50) break; // 安全阀
  }
  const total = store.getMessages().length;
  console.log(`📥 拉取完成：本轮新增 ${added}，累计 ${total} 条`);
  return { added, total };
}

// ---------- 前端 API ----------
const api = express.Router();

// 访问码防护：公网域名 + 极私密聊天记录，API 必须有门（fail-closed + 恒时比较 + 防暴破）
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const fails = new Map(); // ip -> {n, until}
function safeEq(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && nodeCrypto.timingSafeEqual(ba, bb);
}
const guard = (req, res, next) => {
  // 没设访问码 → 拒绝一切，绝不裸奔（改自原来的 fail-open）
  if (!ACCESS_CODE) return res.status(503).json({ error: '服务器未设置 ACCESS_CODE，已拒绝所有请求。到 .env 设好再重启。' });
  const ip = req.ip || req.socket.remoteAddress || 'x';
  const rec = fails.get(ip);
  if (rec && rec.until > Date.now()) return res.status(429).json({ error: '尝试过多，稍后再试' });
  const got = req.headers['x-access-code'] || req.query.code || '';
  if (got && safeEq(got, ACCESS_CODE)) { fails.delete(ip); return next(); }
  const n = (rec?.n || 0) + 1;
  fails.set(ip, { n, until: n >= 5 ? Date.now() + n * 2000 : 0 }); // 5 次起退避
  res.status(401).json({ error: 'unauthorized' });
};
api.use(guard);
api.use(express.json());

api.get('/status', (req, res) => {
  const p = store.getPersona();
  const rd = llmReady();
  res.json({
    count: store.getMessages().length,
    speakers: store.getSpeakers(),
    hasPersona: !!p,
    persona: p && { name: p.name, relationship: p.relationship, summary: p.summary, fidelity_note: p.fidelity_note },
    ready: rd.modeling,
    readyChat: rd.chat,
    llm: llmDescribe(),
    factsCount: store.getFacts().facts.length,
    lastPull, // 最近一次企微拉取结果，便于排查"转发了却没进来"
  });
});

api.get('/messages', (req, res) => {
  const all = store.getMessages();
  res.json({ count: all.length, tail: all.slice(-200) });
});

let modelingInFlight = false;
api.post('/model', async (req, res) => {
  if (modelingInFlight) return res.status(409).json({ error: '正在建模中，请稍候' });
  try {
    const msgs = store.getMessages();
    if (!msgs.length) return res.status(400).json({ error: '还没采集到任何聊天记录' });
    if (!llmReady().modeling) return res.status(400).json({ error: '建模模型没配置好（.env 里 LLM_MODELING_*）' });
    modelingInFlight = true;
    const p = await persona.buildPersona(msgs, req.body?.target || null);
    store.setPersona(p);
    store.setChat([]);
    store.setFacts({ facts: [], lastTurn: 0 });
    res.json({ ok: true, persona: p });
  } catch (e) {
    console.error('建模失败:', e);
    res.status(500).json({ error: e.message });
  } finally { modelingInFlight = false; }
});

api.post('/chat', async (req, res) => {
  try {
    const p = store.getPersona();
    if (!p) return res.status(400).json({ error: '还没建模' });
    const text = (req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: '消息为空' });
    const history = store.getChat();
    const reply = await persona.chat(p, history, text);
    history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    store.setChat(history);
    res.json({ reply });
    // 每 6 条对话后台抽一次长期事实（非阻塞，不影响本次响应）
    if (history.length % 6 === 0) facts.extractFacts().catch((e) => console.warn('facts:', e.message));
  } catch (e) {
    console.error('对话失败:', e);
    res.status(500).json({ error: e.message });
  }
});

api.get('/chat', (req, res) => res.json({ history: store.getChat() }));
api.post('/reset', (req, res) => { store.resetPersona(); res.json({ ok: true }); }); // 只清人设/对话，保留不可再生的原始记录
api.post('/wipe', (req, res) => { // 连原始记录一起清（危险，需显式确认）
  if (req.body?.confirm !== 'DELETE') return res.status(400).json({ error: '需要 confirm:"DELETE"' });
  store.wipeAll(); res.json({ ok: true });
});
// 长期事实：查看 + 人工编辑（单用户场景，人是最可靠的冲突消解器）
api.get('/facts', (req, res) => res.json(store.getFacts()));
api.put('/facts', (req, res) => {
  const arr = Array.isArray(req.body?.facts) ? req.body.facts : [];
  store.setFacts({ facts: arr, lastTurn: store.getFacts().lastTurn || 0 });
  res.json({ ok: true });
});

app.use('/api', api);

// 采集到的媒体文件（同样需要访问码；fail-closed）
app.use('/media', (req, res, next) => {
  if (ACCESS_CODE && safeEq(req.query.code || '', ACCESS_CODE)) return next();
  res.status(ACCESS_CODE ? 401 : 503).end();
}, express.static(MEDIA_DIR));

// ---------- 静态页面 ----------
app.use(express.static(path.resolve('public')));

app.listen(PORT, () => {
  console.log(`\n留声 running → http://localhost:${PORT}`);
  console.log(`回调路径 → ${CALLBACK_PATH}（企业微信填：${process.env.PUBLIC_BASE_URL || 'https://你的域名'}${CALLBACK_PATH}）`);
  const d = llmDescribe(), rd = llmReady();
  console.log(`建模模型 → ${d.modeling} ${rd.modeling ? '✅' : '⚠️ 未配好'}`);
  console.log(`对话模型 → ${d.chat} ${rd.chat ? '✅' : '⚠️ 未配好'}\n`);
});
