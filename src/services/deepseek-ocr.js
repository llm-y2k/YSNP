/**
 * services/deepseek-ocr.js — DeepSeek OCR 工具 API 客户端
 *
 * 协议（https://api-docs.deepseek.com/zh-cn/guides/ocr/）：
 *   POST {base}/v1/tools/ocr  multipart/form-data，仅两个字段：
 *     file    带文件名的图片/PDF/Office 文件（格式按内容判断）
 *     purpose text_recognition | rich_layout_recognition
 *   认证：Authorization: Bearer <key>
 *   识别期间服务端持续发送换行符作前导空白，最终整体响应按一个 JSON 解析：
 *     { id, object, purpose, page_count, pages:[{index,text,finish_reason}], usage }
 *   识别开始后的失败也返回 HTTP 200，但响应体是 { error: {...} }，必须检查。
 *   限制：单文件 100MiB；上传 120s；总时长 180s；账号并发 15。
 */
const zlib = require('zlib');

const DS_OCR_DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DS_OCR_PURPOSES = ['text_recognition', 'rich_layout_recognition'];
// 总时长上限 180s，客户端再多给 5s 余量
const DS_OCR_TIMEOUT_MS = Number(process.env.DS_OCR_TIMEOUT_MS) || 185000;

/* ---------- 转录文本清洗：去掉 <｜ref｜>标签<｜/ref｜> 与 <｜box｜>坐标 整段标记壳，保留正文 ---------- */
function cleanOcrText(text) {
  return String(text || '')
    .replace(/<｜ref｜>[\s\S]*?<｜\/ref｜>/g, '')
    .replace(/<｜\/?[a-zA-Z_]+｜>/g, '')
    .replace(/\[\[\s*-?\d+\s*,\s*-?\d+\s*,\s*-?\d+\s*,\s*-?\d+\s*\]\]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析 rich_layout_recognition 输出为版式段：[{label, text, box}]。
 * box 为归一化 0–1000 的 [x1,y1,x2,y2]，无坐标标记时为 null；
 * 输出中不含任何 <｜box｜> 标记（如 text_recognition）时返回 null。
 */
function parseOcrSegments(raw) {
  const s = String(raw || '');
  if (s.indexOf('<｜box｜>') < 0 && s.indexOf('<｜ref｜>') < 0) return null;
  const segs = [];
  for (const chunk of s.split('<｜ref｜>')) {
    if (!chunk.trim()) continue;
    let label = '', rest = chunk;
    let m = /^([^<｜]*)<｜\/ref｜>/.exec(chunk);
    if (m) { label = m[1]; rest = chunk.slice(m[0].length); }
    let box = null;
    m = /^\s*<｜box｜>\[\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\]<｜\/box｜>/.exec(rest);
    if (m) { box = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]; rest = rest.slice(m[0].length); }
    const text = rest
      .replace(/<｜\/?[a-zA-Z_]+｜>/g, '')
      .replace(/\[\[\s*-?\d+\s*,\s*-?\d+\s*,\s*-?\d+\s*,\s*-?\d+\s*\]\]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
    if (text) segs.push({ label, text, box });
  }
  return segs.length ? segs : null;
}

/* ---------- OCR 调用 ---------- */
function ocrEndpoint(baseUrl) {
  return String(baseUrl || DS_OCR_DEFAULT_BASE_URL).replace(/\/+$/, '') + '/v1/tools/ocr';
}

/**
 * @param {object} opts { baseUrl, apiKey, purpose, buffer, filename, contentType }
 * @returns {Promise<{text:string, raw:string, pageCount:number, truncated:boolean, id:string}>}
 */
async function ocrRecognize(opts) {
  const purpose = DS_OCR_PURPOSES.indexOf(opts.purpose) >= 0 ? opts.purpose : 'text_recognition';
  const fd = new FormData();
  fd.append('purpose', purpose);
  fd.append('file', new Blob([opts.buffer], { type: opts.contentType || 'application/octet-stream' }),
    opts.filename || 'page.png');

  let resp;
  try {
    resp = await fetch(ocrEndpoint(opts.baseUrl), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + opts.apiKey },
      body: fd,
      signal: AbortSignal.timeout(DS_OCR_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error('OCR 请求失败: ' + (e && e.message || e));
  }

  // 前导换行是流式保活空白，等待整体结束再按 JSON 解析
  const bodyText = await resp.text();
  let json = null;
  try { json = JSON.parse(bodyText); } catch (e) { /* 非 JSON：走 HTTP 状态报错 */ }

  if (!resp.ok) {
    const msg = json && json.error && json.error.message;
    throw new Error('OCR HTTP ' + resp.status + (msg ? ': ' + msg : ': ' + bodyText.slice(0, 200)));
  }
  if (json && json.error) {
    throw new Error('OCR 识别失败: ' + (json.error.message || json.error.code || '未知错误'));
  }
  if (!json || !Array.isArray(json.pages)) {
    throw new Error('OCR 返回结构异常');
  }
  const raw = json.pages.map(p => (p && p.text) || '').join('\n');
  return {
    text: cleanOcrText(raw),
    raw,
    segments: parseOcrSegments(raw),
    pageCount: Number(json.page_count) || json.pages.length,
    truncated: json.pages.some(p => p && p.finish_reason === 'length'),
    id: json.id || '',
  };
}

/** dataURL 切图 → 转录文本 */
async function ocrTranscribeDataUrl(opts) {
  const m = /^data:([^;,]+)(?:;base64)?,(.*)$/s.exec(opts.dataUrl || '');
  if (!m) throw new Error('无效的图像 dataURL');
  const mime = m[1];
  const buffer = Buffer.from(m[2], 'base64');
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' })[mime] || 'png';
  return ocrRecognize({
    baseUrl: opts.baseUrl, apiKey: opts.apiKey, purpose: opts.purpose,
    buffer, filename: 'crop.' + ext, contentType: mime,
  });
}

/* ---------- 连通性探测用的最小合法 PNG（64×32，白底带黑色横条模拟文字行） ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function makeTestPng() {
  const w = 64, h = 32;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w);
    row[0] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const ink = (y >= 8 && y < 11 && x >= 6 && x < 58) || (y >= 18 && y < 21 && x >= 6 && x < 40);
      row[1 + x] = ink ? 0 : 255; // 灰度
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 0;  // color type: grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function ocrProbe(opts) {
  return ocrRecognize({
    baseUrl: opts.baseUrl, apiKey: opts.apiKey,
    purpose: DS_OCR_PURPOSES.indexOf(opts.purpose) >= 0 ? opts.purpose : 'text_recognition',
    buffer: makeTestPng(), filename: 'probe.png', contentType: 'image/png',
  });
}

module.exports = {
  DS_OCR_DEFAULT_BASE_URL, DS_OCR_PURPOSES,
  ocrRecognize, ocrTranscribeDataUrl, ocrProbe, cleanOcrText, parseOcrSegments, makeTestPng,
};
