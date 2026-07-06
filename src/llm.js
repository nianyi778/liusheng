// 可插拔模型层：支持 Anthropic 与任意 OpenAI 兼容端点（hermes-agent / sub2api / vLLM / ollama…）
// 用两套 profile：LLM_MODELING（建模）与 LLM_CHAT（对话），各自可选不同 provider/模型。
import Anthropic from '@anthropic-ai/sdk';

function cfg(prefix) {
  return {
    provider: (process.env[`${prefix}_PROVIDER`] || 'anthropic').toLowerCase(),
    baseUrl: process.env[`${prefix}_BASE_URL`] || '',
    key: process.env[`${prefix}_KEY`] || process.env.ANTHROPIC_API_KEY || '',
    model: process.env[`${prefix}_MODEL`] || 'claude-opus-4-8',
    temperature: process.env[`${prefix}_TEMPERATURE`] ? Number(process.env[`${prefix}_TEMPERATURE`]) : undefined,
  };
}

/**
 * 统一补全接口
 * @param {'LLM_MODELING'|'LLM_CHAT'} profile 用哪套配置
 * @param {string} system system prompt
 * @param {Array<{role:'user'|'assistant',content:string}>} messages
 * @param {number} maxTokens
 * @param {number} [temperature]
 * @returns {Promise<string>}
 */
export async function complete({ profile, system, messages, maxTokens = 1024, temperature }) {
  const c = cfg(profile);
  const temp = temperature ?? c.temperature;

  if (c.provider === 'anthropic') {
    const client = new Anthropic({ apiKey: c.key, ...(c.baseUrl ? { baseURL: c.baseUrl } : {}) });
    const r = await client.messages.create({ model: c.model, max_tokens: maxTokens, system, messages });
    return (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }

  // OpenAI 兼容（hermes-agent / sub2api / vLLM / ollama / one-api 等）
  if (c.provider === 'openai') {
    if (!c.baseUrl) throw new Error(`${profile}_BASE_URL 未配置`);
    const url = c.baseUrl.replace(/\/$/, '') + '/chat/completions';
    const oaMessages = [
      { role: 'system', content: system },
      ...messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
    ];
    const body = { model: c.model, messages: oaMessages, max_tokens: maxTokens };
    if (temp != null) body.temperature = temp;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(c.key ? { Authorization: `Bearer ${c.key}` } : {}) },
      body: JSON.stringify(body),
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || j.error) throw new Error(`${c.provider} 调用失败(${resp.status}): ${JSON.stringify(j.error || j).slice(0, 300)}`);
    const content = j.choices?.[0]?.message?.content;
    if (content == null) throw new Error(`返回结构异常: ${JSON.stringify(j).slice(0, 300)}`);
    return content;
  }

  throw new Error(`未知的 provider: ${c.provider}（支持 anthropic / openai）`);
}

export function describe() {
  const m = cfg('LLM_MODELING'), c = cfg('LLM_CHAT');
  return {
    modeling: `${m.provider}:${m.model}${m.baseUrl ? ' @' + m.baseUrl : ''}`,
    chat: `${c.provider}:${c.model}${c.baseUrl ? ' @' + c.baseUrl : ''}`,
  };
}

// 配置是否齐活：openai 要有 base_url；anthropic 要有 key
export function ready() {
  const ok = (p) => { const c = cfg(p); return c.provider === 'openai' ? !!c.baseUrl : !!c.key; };
  return { modeling: ok('LLM_MODELING'), chat: ok('LLM_CHAT') };
}
