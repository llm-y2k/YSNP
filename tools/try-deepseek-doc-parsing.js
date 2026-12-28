/**
 * 实验脚本：DeepSeek 文件解析（Files API + 对话引用 file_id）
 * 流程 https://api-docs.deepseek.com/zh-cn/guides/document_parsing/ ：
 *   1) POST /files  multipart，purpose 必须在 file 之前，解析成功后返回 file_id
 *   2) POST /chat/completions  model=deepseek-flash，content 内 {"type":"file","file_id"} + 文本提问
 * 用法: node tools/try-deepseek-doc-parsing.js [purpose]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const PURPOSE = process.argv[2] || 'rich_layout_recognition';

/* ---- 读取 .env ---- */
function loadEnv() {
  const env = {};
  const raw = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !m[1].startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

/* ---- 与 routes/settings.js 同口径解密 ---- */
function makeDecryptor(env) {
  const raw = env.LLM_ENCRYPTION_KEY || env.JWT_SECRET;
  if (!raw) throw new Error('缺少 LLM_ENCRYPTION_KEY');
  const MASTER_KEY = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : crypto.scryptSync(raw, 'ysnp-llm-encryption-salt-v2', 32);
  return (cipher, iv, tagHex) => {
    if (!cipher || !iv || !tagHex) return '';
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY,
        Buffer.isBuffer(iv) ? iv : Buffer.from(iv));
      d.setAuthTag(Buffer.from(tagHex, 'hex'));
      return Buffer.concat([d.update(cipher), d.final()]).toString('utf8');
    } catch (e) { return '***解密失败***'; }
  }
}

const IMAGES = [
  ['C:/Users/Administrator/.qoder/tmp/E--Dev-YSNP/images/1863885b-c1f0-462f-a31d-5f52b73c90f9/71f822c3-ed58-40c4-8297-ce0d169c1afc--387a2656-498c-458c-a9bb-70d04aad3fc3.jpg', 'essay-1-letter.jpg'],
  ['C:/Users/Administrator/.qoder/tmp/E--Dev-YSNP/images/1863885b-c1f0-462f-a31d-5f52b73c90f9/493f0f36-1319-429a-b1eb-f413745d4c6f--6e9bca20-db6d-46fe-9f74-085c9c9e2a42.jpg', 'essay-2-yellow-river.jpg'],
  ['C:/Users/Administrator/.qoder/tmp/E--Dev-YSNP/images/1863885b-c1f0-462f-a31d-5f52b73c90f9/0fa629ab-0e07-47b2-b700-291d72c191d9--796d1a72-70de-4cf0-80ce-6a7fa0389256.jpg', 'student-info.jpg'],
];

async function uploadFile(baseUrl, apiKey, filePath, filename, purpose) {
  const fd = new FormData();
  fd.append('purpose', purpose); // 必须在 file 之前
  fd.append('file', new Blob([fs.readFileSync(filePath)], { type: 'image/jpeg' }), filename);
  const t0 = Date.now();
  const resp = await fetch(baseUrl.replace(/\/+$/, '') + '/files', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey },
    body: fd,
    signal: AbortSignal.timeout(180000),
  });
  const body = await resp.text();
  let json; try { json = JSON.parse(body); } catch { json = { raw: body }; }
  console.log(`[upload] ${filename} -> HTTP ${resp.status} (${Date.now() - t0}ms)`, JSON.stringify(json).slice(0, 300));
  if (!resp.ok) throw new Error('upload failed: ' + body.slice(0, 300));
  return json.id;
}

async function main() {
  const env = loadEnv();
  const decrypt = makeDecryptor(env);
  const db = new DatabaseSync(path.join(ROOT, 'data', 'ysnp.db'), { readOnly: true });
  const rows = db.prepare('SELECT * FROM ocr_settings').all();
  let apiKey = '', baseUrl = 'https://api.deepseek.com';
  for (const r of rows) {
    const k = decrypt(r.key_cipher, r.key_iv, r.key_tag);
    if (k && !k.startsWith('***') && k.length >= 12 && !k.startsWith('sk-test')) {
      apiKey = k; baseUrl = r.base_url || baseUrl; break;
    }
  }
  db.close();
  if (!apiKey) throw new Error('未找到可用的 DeepSeek OCR Key');
  console.log('[key] ' + apiKey.slice(0, 7) + '...  baseUrl=' + baseUrl + '  purpose=' + PURPOSE);

  const fileIds = [];
  for (const [p, name] of IMAGES) {
    fileIds.push(await uploadFile(baseUrl, apiKey, p, name, PURPOSE));
  }

  const content = fileIds.map((id, i) => ({ type: 'file', file_id: id }));
  content.push({
    type: 'text',
    text: [
      '附件共三张答题卡切片图：',
      '图1、图2 是同一位学生的英语作文答卷（图1 为致 Miss Chen 的感谢信，图2 为介绍黄河的短文），卷面上有教师批改痕迹；',
      '图3 是该生的考生信息条（学院/班级/姓名/学号/序号）。',
      '请完成：',
      '1) 从图3 提取学生姓名与学号（若字迹无法确认请说明）；',
      '2) 分别转录图1、图2 中学生书写的作文原文（保留学生笔误，不要按批改修正）；',
      '3) 结合卷面批改痕迹，对两篇作文分别按 25 分制评分，从内容要点、语言准确性、篇章结构、书写规范四个维度给出分项得分、总分与简要评语。',
      '请用中文回答，按 1/2/3 编号输出。',
    ].join('\n'),
  });

  const t0 = Date.now();
  const resp = await fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(300000),
  });
  const body = await resp.text();
  console.log(`[chat] HTTP ${resp.status} (${Date.now() - t0}ms)`);
  let json; try { json = JSON.parse(body); } catch { console.log(body.slice(0, 2000)); return; }
  if (json.error) { console.log(JSON.stringify(json.error, null, 2)); return; }
  console.log('---- usage ----');
  console.log(JSON.stringify(json.usage));
  console.log('---- answer ----');
  console.log(json.choices[0].message.content);
}

main().catch((e) => { console.error('[FATAL]', e.message); process.exit(1); });
