/**
 * services/llm-client.js — OpenAI 兼容 chat/completions 自适应客户端
 *
 * 调用方只需提供 baseUrl / model / apiKey 与消息体，协议差异全部在运行时自动探测：
 *  - URL 前缀：base 未含版本段时先试 {base}/chat/completions，404 再试 {base}/v1/chat/completions；
 *  - 字段降级：400 且报错指向具体字段时，依次剥掉 response_format / thinking /
 *    image detail / temperature，或切换 max_tokens ↔ max_completion_tokens 命名；
 *  - 响应读取：content 兼容字符串与 parts 数组，正文为空时回落 reasoning_content，
 *    并回传 finish_reason 供调用方检测输出截断。
 */

const DEFAULT_CHAT_TIMEOUT_MS = Number(process.env.AI_CALL_TIMEOUT_MS) || 180000;

function endpointVariants(baseUrl) {
  const b = String(baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(b)) return [b];
  if (/\/v\d+$/i.test(b)) return [b + '/chat/completions'];
  return [b + '/chat/completions', b + '/v1/chat/completions'];
}

function stripDetail(messages) {
  return messages.map(m => {
    if (!Array.isArray(m.content)) return m;
    return Object.assign({}, m, {
      content: m.content.map(p => {
        if (p && p.type === 'image_url' && p.image_url && p.image_url.detail) {
          return { type: 'image_url', image_url: { url: String(p.image_url.url || '') } };
        }
        return p;
      }),
    });
  });
}

/** 依据报错措辞剥掉一个不受支持的请求字段；返回是否做了降级（可继续重试） */
function degrade(caps, hint) {
  const generic = /(unknown|unrecognized|unsupported|not supported|invalid|unexpected|extra)[^\n]{0,60}(field|parameter|property|argument)|字段|参数/.test(hint);
  if (caps.responseFormat && (/response_format/.test(hint) || generic)) { caps.responseFormat = false; return true; }
  if (caps.thinking && (/thinking/.test(hint) || generic)) { caps.thinking = false; return true; }
  if (caps.detail && (/\bdetail\b/.test(hint) || generic)) { caps.detail = false; return true; }
  if (caps.temperature && (/temperature/.test(hint) || generic)) { caps.temperature = false; return true; }
  if (!caps.maxKeySwapped && /max[_ ]tokens|max[_ ]completion[_ ]tokens/.test(hint)) {
    caps.maxKey = caps.maxKey === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
    caps.maxKeySwapped = true;
    return true;
  }
  return false;
}

/**
 * 探测结果按端点/模型缓存：字段兼容结论与 URL 前缀对同一部署是稳定属性，
 * 复用可避免每次调用都重吃一轮 400/404（限速网关上尤其重要）。
 */
const capsCache = new Map();
const CAPS_CACHE_MAX = 64;

/**
 * @param {object} opts { baseUrl, apiKey, model, messages, temperature, maxTokens,
 *                        responseFormat, thinking, timeoutMs }
 * @returns {Promise<{text:string, finishReason:string}>}
 * @throws Error HTTP 失败 / 返回结构异常 / 无法自愈的请求错误
 */
async function chatCompletion(opts) {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const apiKey = String(opts.apiKey || '');
  const temperature = opts.temperature == null ? 0 : Number(opts.temperature);
  const maxTokens = Number(opts.maxTokens) || 4096;
  const variants = endpointVariants(opts.baseUrl);
  const capsKey = String(opts.baseUrl || '') + '|' + String(opts.model || '');
  const cached = capsCache.get(capsKey);
  const caps = cached
    ? Object.assign({}, cached)
    : {
        responseFormat: !!opts.responseFormat,
        thinking: !!opts.thinking,
        detail: true,
        temperature: opts.temperature !== null,
        maxKey: 'max_tokens',
        maxKeySwapped: false,
      };
  let vi = cached && cached.endpointIdx < variants.length ? cached.endpointIdx : 0;
  const maxAttempts = 3 + Object.keys(caps).length;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const body = { model: opts.model, messages: caps.detail ? messages : stripDetail(messages) };
    if (caps.temperature) body.temperature = temperature;
    body[caps.maxKey] = maxTokens;
    if (caps.responseFormat && opts.responseFormat) body.response_format = opts.responseFormat;
    if (caps.thinking && opts.thinking) body.thinking = opts.thinking;

    let resp;
    try {
      resp = await fetch(variants[vi], {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs || DEFAULT_CHAT_TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error('模型服务请求失败：' + (e && e.message || e));
    }

    if (resp.ok) {
      const json = await resp.json().catch(() => null);
      const ch = json && Array.isArray(json.choices) ? json.choices[0] : null;
      const msg = ch && ch.message;
      if (!msg) throw new Error('AI 返回结构异常');
      let text = '';
      if (Array.isArray(msg.content)) {
        text = msg.content.filter(c => c && c.type === 'text').map(c => c.text || '').join('');
      } else {
        text = String(msg.content == null ? '' : msg.content);
      }
      if (!text && msg.reasoning_content) text = String(msg.reasoning_content);
      if (capsCache.size >= CAPS_CACHE_MAX) capsCache.clear();
      capsCache.set(capsKey, {
        responseFormat: caps.responseFormat, thinking: caps.thinking, detail: caps.detail,
        temperature: caps.temperature, maxKey: caps.maxKey, maxKeySwapped: caps.maxKeySwapped,
        endpointIdx: vi,
      });
      return { text, finishReason: String(ch.finish_reason || '') };
    }

    const txt = await resp.text().catch(() => '');
    // 多数 OpenAI 兼容端点要求 /v1 前缀，404 时自动换候选地址
    if (resp.status === 404 && vi + 1 < variants.length) { vi++; continue; }
    if ((resp.status === 400 || resp.status === 422) && degrade(caps, String(txt).toLowerCase())) continue;
    throw new Error('AI HTTP ' + resp.status + ' ' + String(txt).slice(0, 300));
  }
  throw new Error('AI 调用失败：请求字段兼容降级次数已用尽');
}

module.exports = { chatCompletion, endpointVariants };
