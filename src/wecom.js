// 企业微信 · 微信客服 API（access_token / sync_msg / media）
const BASE = 'https://qyapi.weixin.qq.com/cgi-bin';

let tokenCache = { token: null, exp: 0 };

export async function getAccessToken(corpid, secret) {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.exp) return tokenCache.token;
  const url = `${BASE}/gettoken?corpid=${encodeURIComponent(corpid)}&corpsecret=${encodeURIComponent(secret)}`;
  const j = await (await fetch(url)).json();
  // 60020 = 出口 IP 不在「企业可信IP」白名单（新企业首测最常见的墙），单独提示
  if (j.errcode === 60020) throw new Error(`gettoken 60020：服务器出口IP未加入「企业可信IP」白名单。到 微信客服→API→企业可信IP 里加上本机公网IP。errmsg=${j.errmsg}`);
  if (j.errcode !== 0) throw new Error(`gettoken 失败: ${j.errcode} ${j.errmsg}`);
  tokenCache = { token: j.access_token, exp: now + (j.expires_in - 200) * 1000 };
  return tokenCache.token;
}

export async function syncKfMsg(accessToken, { cursor, kfToken, openKfId }) {
  const url = `${BASE}/kf/sync_msg?access_token=${accessToken}`;
  const body = { cursor: cursor || '', token: kfToken, limit: 1000, voice_format: 0 };
  if (openKfId) body.open_kfid = openKfId;
  const j = await (await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  if (j.errcode !== 0) throw new Error(`sync_msg 失败: ${j.errcode} ${j.errmsg}`);
  return j; // { next_cursor, has_more, msg_list }
}

export async function downloadMedia(accessToken, mediaId) {
  const url = `${BASE}/media/get?access_token=${accessToken}&media_id=${encodeURIComponent(mediaId)}`;
  const r = await fetch(url);
  const buf = Buffer.from(await r.arrayBuffer());
  // 出错时企微返回 HTTP 200 + JSON 错误体（无 content-disposition）；别把错误 JSON 当媒体存盘
  if (!r.headers.get('content-disposition') && buf.length < 1024 && buf[0] === 0x7b) {
    let j = null; try { j = JSON.parse(buf.toString('utf8')); } catch {}
    if (j && typeof j.errcode === 'number' && j.errcode !== 0) throw new Error(`media/get 失败: ${j.errcode} ${j.errmsg}`);
  }
  return { buf, contentType: r.headers.get('content-type') || '' };
}

// 解析合并转发 item 的文本 + 媒体（含一层嵌套合并转发的展开）
function parseMergedItem(it, parentTs, idxPrefix, out) {
  let content = {};
  try { content = typeof it.msg_content === 'string' ? JSON.parse(it.msg_content) : (it.msg_content || {}); } catch {}
  // 嵌套的合并转发：递归展开而不是丢成占位符
  if ((it.msgtype === 'merged_msg' || it.msgtype === 'chatrecord') && Array.isArray(content?.item || content?.merged_msg?.item)) {
    const inner = content.item || content.merged_msg.item;
    inner.forEach((sub, k) => parseMergedItem(sub, it.send_time || parentTs, `${idxPrefix}.${k}`, out));
    return;
  }
  const text = content?.text?.content ?? content?.content ?? content?.text ?? '';
  const mediaId = content?.image?.media_id || content?.voice?.media_id || content?.video?.media_id || content?.file?.media_id || null;
  out.push({
    kind: 'merged_item', sender: it.sender_name || null, ts: it.send_time || parentTs,
    msgtype: it.msgtype, media_id: mediaId,
    text: it.msgtype === 'text' ? String(text || '') : `[${it.msgtype}]`,
    _idx: idxPrefix,
  });
}

// 把一条微信客服消息拍平成 0~N 条标准记录
// origin: 3=外部用户(转发者) 4=系统 5=接待人员
export function normalizeKfMsg(msg) {
  // external_userid 保留：将来做多用户/多对象拆分要用（现在丢了以后拆不开）
  const base = { msgid: msg.msgid, ts: msg.send_time, origin: msg.origin, external_userid: msg.external_userid || null };
  const out = [];
  const push = (o) => out.push({ ...base, _idx: out.length, ...o });

  switch (msg.msgtype) {
    case 'text': push({ kind: 'text', sender: null, text: msg.text?.content || '' }); break;
    case 'merged_msg': {
      const items = msg.merged_msg?.item || [];
      const tmp = [];
      items.forEach((it, i) => parseMergedItem(it, msg.send_time, `m${i}`, tmp));
      tmp.forEach((t) => out.push({ ...base, ...t }));
      break;
    }
    case 'image': push({ kind: 'image', media_id: msg.image?.media_id, text: '[图片]' }); break;
    case 'voice': push({ kind: 'voice', media_id: msg.voice?.media_id, text: '[语音]' }); break;
    case 'video': push({ kind: 'video', media_id: msg.video?.media_id, text: '[视频]' }); break;
    case 'file':  push({ kind: 'file',  media_id: msg.file?.media_id,  text: `[文件]${msg.file?.filename ? ' ' + msg.file.filename : ''}` }); break;
    case 'event': break; // enter_session 等系统事件不入语料
    default:      push({ kind: msg.msgtype, text: `[${msg.msgtype}]` });
  }
  return out;
}
