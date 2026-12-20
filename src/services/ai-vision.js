/**
 * services/ai-vision.js — 多模态 AI 判分服务
 *
 * 一次性提交一组切图（每题/每个 part+qno 一张，可能由同 part+qno 的多张区域合并而成），
 * 让模型按题号返回识别结果；再用 part+qno 与题库标准答案核对，给出每题分数。
 *
 * 识别路径（按顺序尝试）：
 *   1) 结构化 JSON：兼容 OpenAI / DashScope compatible-mode 的 chat/completions，
 *      适用于 qwen-vl 等遵循 JSON 指令的 VLM。
 *   2) OCR 转录：针对 PaddleOCR-VL 等只做文字转录、不遵循 JSON 的模型。
 *      逐张切图调用转录；涂卡区按"可见字母补集"反推涂黑答案；主观题转录文本后再评分。
 *   3) 确定性模拟：无有效 Key 或上述都失败时，保证整条链路可联调。
 */
const { decryptKey } = require('../routes/settings');

function normPart(p) {
  return String(p == null ? '' : p).replace(/^part\s*/i, '').trim();
}
function normQno(q) {
  return String(q == null ? '' : q).replace(/^q\.?\s*/i, '').trim();
}
function keyOf(part, qno) {
  return normPart(part) + ':' + normQno(qno);
}

function qnoMatchInCrop(qNo, cropQno) {
  const q = normQno(qNo);
  const c = normQno(cropQno);
  if (q === c) return { pos: 0, multi: false };
  const m = c.match(/^(\d+)\s*[-~]\s*(\d+)$/);
  if (m) {
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    const n = parseInt(q, 10);
    if (!isNaN(n) && n >= a && n <= b) return { pos: n - a, multi: true };
  }
  if (c.indexOf(',') >= 0) {
    const parts = c.split(',').map(s => normQno(s));
    const idx = parts.indexOf(q);
    if (idx >= 0) return { pos: idx, multi: true };
  }
  return null;
}

function mapCropsToQuestions(questions, cropMeta) {
  return cropMeta.map((c, i) => {
    const cp = normPart(c.part);
    const exact = questions.filter(q => keyOf(q.part, q.q_no) === keyOf(c.part, c.qno));
    if (exact.length) {
      return { crop_index: i, crop: c, items: exact.map(q => ({ q, pos: 0, multi: false })) };
    }
    const ranged = questions
      .filter(q => normPart(q.part) === cp)
      .map(q => ({ q, mm: qnoMatchInCrop(q.q_no, c.qno) }))
      .filter(x => x.mm)
      .map(x => ({ q: x.q, pos: x.mm.pos, multi: x.mm.multi }));
    return { crop_index: i, crop: c, items: ranged };
  });
}

function answerChar(s) {
  return String(s == null ? '' : s).replace(/[^A-Ea-e]/g, '').toUpperCase();
}
function answerAt(recognized, pos, multi) {
  const chars = answerChar(recognized).split('');
  if (!chars.length) return '';
  return multi ? (chars[pos] || chars[chars.length - 1]) : chars[0];
}

function buildPrompt(questions, cropMeta, mapping) {
  const qList = questions.map((q, i) => ({
    idx: i + 1, part: normPart(q.part), q_no: normQno(q.q_no),
    q_type: q.q_type, channel: q.channel, per_score: q.per_score, rubric: q.rubric || undefined,
  }));
  const cList = cropMeta.map((c, i) => ({
    crop_index: i, part: normPart(c.part), q_no: normQno(c.qno), type: c.type,
    covers_questions: (mapping[i] && mapping[i].items || []).map(x => normQno(x.q.q_no)),
  }));
  return [
    '你是严谨的阅卷识别助手。下面按顺序给出若干张「答题区切图」，每张切图对应一道题或一组选择题，已标注 part 与题号。',
    '请逐张识别学生的作答，并严格只输出一个 JSON 对象，不要任何解释文字、不要 markdown 代码块。',
    'JSON 格式：',
    '{"results":[{"crop_index":0,"part":"...","q_no":"...","recognized":"识别到的学生答案原文","score":<0到该题满分之间的数>,"confidence":<0到1>,"errors":[{"line":1,"word":"原词","suggest":"改正","type":"spelling","reason":"简述"}]}]}',
    '规则：',
    '1) crop_index、part、q_no 必须与输入的切图元数据逐字对应。',
    '2) 选择题(choice/omr)：recognized 填学生涂选选项字母；若一张图覆盖多道选择题(如题号1-25)，请按题号顺序拼接，如 "ABACD..."。score 与 errors 请留空。',
    '3) 主观题(subjective/multimodal)：recognized 必须按学生书写的物理行逐行转录，行与行之间用换行符分隔，不要合并段落；score 按 rubric 与满分给一个 0..满分的分值。',
    '4) 主观题 errors 逐条列出单词拼写与语法错误：line 为 recognized 中该词所在的行号（从 1 起，与换行一一对应），word 为该行中学生写下的原词（逐字照抄），suggest 为正确写法，type 取 spelling/grammar/punctuation 之一，reason 用一句中文说明且禁止出现英文双引号；没有错误则给空数组。',
    '5) 无法识别时 confidence 给 0~0.3，并尽量给出合理推断。',
    '切图与题号对应（图片按数组顺序）：' + JSON.stringify(cList),
    '题目与评分信息：' + JSON.stringify(qList),
  ].join('\n');
}

function chatUrl(baseUrl) {
  return String(baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1')
    .replace(/\/+$/, '') + '/chat/completions';
}

// 单次 AI 调用超时：PaddleOCR-VL 类模型单张切图实测 35~55s，给足余量；无超时会让接口挂起时永远等待
const AI_CALL_TIMEOUT_MS = Number(process.env.AI_CALL_TIMEOUT_MS) || 90000;

/** 结构化 JSON 路径：一次性提交所有切图 */
async function callChat({ baseUrl, model, apiKey, systemPrompt, images }) {
  const content = [{ type: 'text', text: systemPrompt }];
  for (const dataUrl of images) {
    content.push({ type: 'image_url', image_url: { url: dataUrl, detail: 'high' } });
  }
  const resp = await fetch(chatUrl(baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model: model || 'qwen-vl-max',
      messages: [{ role: 'user', content }],
      temperature: 0, max_tokens: 2048,
    }),
    signal: AbortSignal.timeout(AI_CALL_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error('AI HTTP ' + resp.status + ' ' + txt.slice(0, 300));
  }
  const json = await resp.json();
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  if (!msg) throw new Error('AI 返回结构异常');
  if (Array.isArray(msg.content)) {
    return msg.content.filter(c => c.type === 'text').map(c => c.text || '').join('');
  }
  return String(msg.content || '');
}

/** 单图 OCR/文本调用：可只传文本（用于评分），也可传一张图片（用于转录） */
async function callOnce({ baseUrl, model, apiKey, prompt, imageDataUrl, maxTokens }) {
  const content = [{ type: 'text', text: prompt }];
  if (imageDataUrl) content.push({ type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } });
  const resp = await fetch(chatUrl(baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model: model || 'qwen-vl-max',
      messages: [{ role: 'user', content }],
      temperature: 0, max_tokens: maxTokens || 1200,
    }),
    signal: AbortSignal.timeout(AI_CALL_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error('AI HTTP ' + resp.status + ' ' + txt.slice(0, 200));
  }
  const json = await resp.json();
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  if (!msg) throw new Error('AI 返回结构异常');
  if (Array.isArray(msg.content)) {
    return msg.content.filter(c => c.type === 'text').map(c => c.text || '').join('');
  }
  return String(msg.content || '');
}

function extractJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  try { return JSON.parse(s); } catch (e) { return null; }
}

/**
 * 解析涂卡区 OCR 文本 → 按题号排序的字母串。
 * PaddleOCR-VL 输出形如 `1 [A][B][D]`（可见字母），涂黑答案为其补集 C。
 * 也兼容 `1=C` / `1C` / `1. C` 等直接给字母的形式。
 */
function parseOmrText(text) {
  const map = {};
  const LETTERS = ['A', 'B', 'C', 'D']; // 涂卡区仅 A-D
  const s = String(text || '');
  // 逐题匹配：`1 [A][B][D]`（可见字母）/ `1=C` / `1C`；一行可含多题，用全局匹配逐个抓
  const re = /(\d+)\s*((?:\[[A-Da-d]\]\s*){1,4}|[=:＝]\s*[A-Da-d]|[A-Da-d]\b)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const qno = parseInt(m[1], 10);
    if (map[qno] != null) continue;
    const tail = m[2] || '';
    let ans = '';
    const bracket = Array.from(tail.matchAll(/\[([A-Da-d])\]/gi)).map(x => x[1].toUpperCase());
    if (bracket.length) {
      const visible = Array.from(new Set(bracket));
      const missing = LETTERS.filter(L => visible.indexOf(L) < 0);
      if (bracket.length === 1) ans = bracket[0];        // 单个 [C] 直接视为涂 C
      else if (missing.length === 1) ans = missing[0];    // 三个可见 → 补集即涂黑项
      else ans = missing[0] || bracket[0];
    } else {
      const eq = tail.match(/[=:＝]\s*([A-Da-d])/i);
      ans = eq ? eq[1].toUpperCase() : tail.trim().toUpperCase().slice(0, 1);
    }
    if (ans && LETTERS.indexOf(ans) >= 0) map[qno] = ans;
  }
  return Object.keys(map).map(Number).sort((a, b) => a - b).map(k => map[k]).join('');
}

/** 转录文本 → 非空行数组（行号即物理手写行号，供错误定位与前端画线对齐） */
function transLines(text) {
  return String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

/**
 * 归一化模型返回的错误清单：只保留可定位、可展示的字段。
 * line 从 1 起；word 必须非空（前端靠它在行内定位画红线）。
 */
function normalizeErrors(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const word = String(e.word || e.original || '').trim();
    if (!word) continue;
    const line = Math.max(1, Math.round(Number(e.line) || 1));
    out.push({
      line,
      word,
      suggest: String(e.suggest || e.correction || '').trim(),
      type: ['spelling', 'grammar', 'punctuation'].indexOf(String(e.type)) >= 0 ? String(e.type) : 'grammar',
      reason: String(e.reason || e.explain || '').trim(),
    });
    if (out.length >= 60) break;
  }
  return out;
}

/**
 * 评分响应容错解析：推理模型常在 reason 里夹带未转义的英文双引号，
 * 严格 JSON.parse 会整体失败。先走严格解析，失败再按字段顺序做正则容错
 * （约定 reason 为对象最后一个字段，惰性匹配可跨过内部引号直到收尾引号）。
 */
function parseGrade(text) {
  const strict = extractJson(text);
  if (strict && strict.score != null) return strict;
  const s = String(text || '');
  const scoreM = s.match(/"score"\s*:\s*(\d+(?:\.\d+)?)/);
  const objRe = /\{\s*"line"\s*:\s*(\d+)\s*,\s*"word"\s*:\s*"([^"]*)"\s*(?:,\s*"suggest"\s*:\s*"([^"]*)"\s*)?(?:,\s*"type"\s*:\s*"([A-Za-z]+)"\s*)?(?:,\s*"reason"\s*:\s*"([\s\S]*?)"\s*)?\}/g;
  const errors = [];
  let m;
  while ((m = objRe.exec(s)) !== null) {
    errors.push({ line: m[1], word: m[2], suggest: m[3] || '', type: m[4] || '', reason: m[5] || '' });
  }
  if (scoreM == null && !errors.length) return strict;
  return { score: scoreM ? Number(scoreM[1]) : (strict && strict.score), errors };
}

/** 主观题评分：让模型按 rubric 给分并逐条指出单词/语法错误，失败则基于转录文本长度启发式兜底 */
async function scoreSubjective({ baseUrl, model, apiKey, text, rubric, full }) {
  const lines = transLines(text).slice(0, 80);
  const numbered = lines.map((t, i) => (i + 1) + '| ' + t).join('\n');
  const prompt = [
    '你是阅卷评分助手。请依据学生作答与评分标准给出分数，并逐条指出作答中的单词拼写与语法错误。',
    '学生作答（按行编号，行号即手写行号）：',
    numbered || '（空）',
    '评分标准：' + (rubric || '内容完整、结构清晰、语言准确'),
    '满分：' + full,
    '只输出一个 JSON，不要其他文字：',
    '{"score":<0到' + full + '的数字>,"errors":[{"line":<行号>,"word":"该行中学生写下的原词","suggest":"正确写法","type":"spelling|grammar|punctuation","reason":"一句中文说明"}]}',
    '直接输出该 JSON，禁止输出推理过程或解释；字段顺序固定为 line、word、suggest、type、reason；reason 放在最后且其中禁止出现英文双引号（需要引用时改用中文引号）。',
    '没有错误时 errors 给空数组。word 必须逐字照抄学生原词，便于在答卷上定位。',
  ].join('\n');
  try {
    // 推理模型的 reasoning 会占用输出额度：额度不足时正文被截断为空，给足 max_tokens 并要求直出 JSON
    const raw = await callOnce({ baseUrl, model, apiKey, prompt, maxTokens: 8000 });
    const j = parseGrade(raw);
    if (j && j.score != null) {
      const s = Number(j.score);
      if (isFinite(s)) {
        return {
          score: Math.min(full, Math.max(0, s)), confidence: 0.8, source: 'ai',
          errors: normalizeErrors(j.errors),
        };
      }
    }
    // 纯数字兜底：仅在模型只输出一个分数数字时采用，避免误取转录文本里的数字
    const trimmed = String(raw || '').trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const s = Number(trimmed);
      if (isFinite(s) && s <= full) return { score: s, confidence: 0.7, source: 'ai', errors: [] };
    }
    console.error('[ai-vision] 主观题评分响应无法解析，降级启发式:', trimmed.slice(0, 300));
  } catch (e) { console.error('[ai-vision] 主观题评分调用失败，降级启发式:', e.message); }
  // 启发式：按真实转录文本的有效内容量评分（OCR 模型只转录、不推理打分）
  const excerpt = lines.join('\n');
  const clean = excerpt
    .replace(/^\s*从此处开始作答\s*/, '')
    .replace(/必须使用[^。]*。?/g, '');
  const words = clean.match(/[A-Za-z]+/g) || [];
  const sentences = (clean.match(/[.!?]/g) || []).length;
  let ratio;
  if (words.length < 10) ratio = 0;
  else if (words.length < 40) ratio = 0.45;
  else if (words.length < 80) ratio = 0.65;
  else if (words.length < 140) ratio = 0.8;
  else ratio = 0.88;
  if (sentences >= 5) ratio = Math.min(1, ratio + 0.05);
  return { score: Math.round(full * ratio * 10) / 10, confidence: 0.6, source: 'heuristic', errors: [] };
}

/** OCR 转录路径：逐张切图转录 + 规则解析 + 主观题评分（各切图并行，避免串行等待单次 30~50s 的模型） */
async function recognizeWithOcr(questions, cropMeta, setting) {
  const mapping = mapCropsToQuestions(questions, cropMeta);
  const { baseUrl, model, apiKey } = setting;
  const rawResults = await Promise.all(cropMeta.map(async (c, i) => {
    const m = mapping[i];
    const isChoice = c.channel === 'omr' || /choice|omr/i.test(c.type || '') ||
      m.items.some(x => x.q.q_type === 'choice' || x.q.channel === 'omr');
    let recognized = '', score = null, confidence = 0.8, scoreSource = null, errors = [];
    if (isChoice) {
      const prompt = '这是答题卡涂卡区切图。请逐行识别每道题涂黑（涂实心）的选项字母。' +
        '输出格式：题号=字母，多项用空格分隔，例如：1=C 2=B。' +
        '注意：形如 [A][B][D] 表示该题可见字母为A、B、D，涂黑的是缺失的字母C。';
      const txt = await callOnce({ baseUrl, model, apiKey, prompt, imageDataUrl: c.imageDataUrl });
      recognized = parseOmrText(txt) || String(txt || '').trim();
      confidence = /[A-E]/.test(recognized) ? 0.85 : 0.4;
    } else {
      const prompt = '请原样转录图片中学生手写的作答文字，按书写的物理行逐行输出，行与行之间用换行分隔。不要解释，不要输出印刷体的说明文字。';
      let txt = await callOnce({ baseUrl, model, apiKey, prompt, imageDataUrl: c.imageDataUrl });
      // 模型偶发返回空转录（网关多后端抖动），重试一次避免整题被判 0 分
      if (!String(txt || '').trim()) {
        txt = await callOnce({ baseUrl, model, apiKey, prompt, imageDataUrl: c.imageDataUrl });
      }
      recognized = String(txt || '').trim();
      const first = m.items[0] && m.items[0].q;
      const full = first ? Number(first.per_score) || 1 : 1;
      const sc = await scoreSubjective({ baseUrl, model, apiKey, text: recognized, rubric: first && first.rubric, full });
      score = sc.score; confidence = sc.confidence; scoreSource = sc.source;
      errors = sc.errors || [];
    }
    const obj = {
      crop_index: i, part: normPart(c.part), q_no: normQno(c.qno),
      recognized, confidence,
    };
    if (score != null) obj.score = score;
    if (errors.length) obj.errors = errors;
    obj._scoreSource = scoreSource;
    return obj;
  }));
  const results = reconcile(cropMeta, mapping, rawResults);
  return {
    engine: String(model || 'ocr') + ' · OCR转录',
    simulated: false,
    results,
    scoreSources: rawResults.map(r => r._scoreSource),
  };
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

function simulatedAnswerString(items, seed) {
  const letters = ['A', 'B', 'C', 'D'];
  return items.map((it, pos) => {
    const q = it.q;
    let ans = answerChar(q.answer).slice(0, 1) || 'A';
    const h = hashStr(seed + '|' + keyOf(q.part, q.q_no) + '|' + pos);
    if (h % 5 === 0) ans = letters[(letters.indexOf(ans) + 1 + (h % 3)) % 4];
    return ans;
  }).join('');
}

function reconcile(cropMeta, mapping, rawResults) {
  const results = [];
  mapping.forEach((m, i) => {
    let r = rawResults.find(x => Number(x.crop_index) === i);
    if (!r) r = rawResults.find(x => keyOf(x.part, x.q_no) === keyOf(m.crop.part, m.crop.qno));
    r = r || {};
    const recognized = r.recognized != null ? String(r.recognized) : '';
    let confidence = r.confidence != null ? Number(r.confidence) : 0.75;
    if (!isFinite(confidence)) confidence = 0.75;
    confidence = Math.min(1, Math.max(0, confidence));
    if (!m.items.length) return;
    m.items.forEach(it => {
      const q = it.q;
      const qType = q.q_type || (q.channel === 'omr' ? 'choice' : 'subjective');
      const out = {
        question_id: q.id, crop_index: i,
        part: normPart(q.part), q_no: normQno(q.q_no),
        q_type: qType, channel: q.channel,
        per_score: Number(q.per_score) || 0,
        recognized, confidence,
      };
      if (qType === 'choice' || q.channel === 'omr') {
        const ans = answerAt(recognized, it.pos, it.multi);
        out.student_answer = ans;
        out.correct = ans === answerChar(q.answer).slice(0, 1);
        out.score = out.correct ? out.per_score : 0;
      } else {
        let sc = Number(r.score);
        if (!isFinite(sc)) sc = out.per_score * 0.8;
        out.score = Math.min(out.per_score, Math.max(0, Math.round(sc * 10) / 10));
        if (r._scoreSource) out.scoreSource = r._scoreSource;
        const errs = normalizeErrors(r.errors);
        if (errs.length) out.errors = errs;
      }
      results.push(out);
    });
  });
  return results;
}

function simulateRecognize(questions, cropMeta, mapping, sheetKey) {
  const raw = cropMeta.map((c, i) => {
    const m = mapping[i];
    const h = hashStr(sheetKey + '|' + i + '|' + keyOf(c.part, c.qno));
    const confidence = +(0.78 + (h % 20) / 100).toFixed(2);
    const hasChoice = m.items.some(x => x.q.q_type === 'choice' || x.q.channel === 'omr');
    if (hasChoice) {
      return {
        crop_index: i, part: normPart(c.part), q_no: normQno(c.qno),
        recognized: simulatedAnswerString(m.items, sheetKey), confidence,
      };
    }
    const first = m.items[0] && m.items[0].q;
    const full = first ? Number(first.per_score) || 1 : 1;
    const ratio = 0.6 + (h % 41) / 100;
    return {
      crop_index: i, part: normPart(c.part), q_no: normQno(c.qno),
      recognized: '（模拟识别）第一行要点作答\n第二行补充说明',
      score: Math.min(full, Math.max(0, Math.round(full * ratio * 10) / 10)), confidence,
      errors: [
        { line: 1, word: '要点', suggest: '要点一', type: 'spelling', reason: '模拟拼写错误，用于复核页红线标注联调' },
        { line: 2, word: '补充', suggest: '进一步补充', type: 'grammar', reason: '模拟语法错误，用于复核页红线标注联调' },
      ],
    };
  });
  return { engine: 'simulation', simulated: true, results: reconcile(cropMeta, mapping, raw) };
}

async function recognize({ adapter, teacherId, questions, cropMeta, sheetKey }) {
  const mapping = mapCropsToQuestions(questions, cropMeta);
  const setting = await adapter.one('SELECT * FROM llm_settings WHERE teacher_id = ?', [teacherId]);
  const apiKey = setting ? decryptKey(setting.key_cipher, setting.key_iv, setting.key_tag) : '';
  const isRealKey = apiKey && apiKey !== '***解密失败***' && !/^sk-test/i.test(apiKey) && apiKey.length >= 12;
  const baseUrl = setting && setting.base_url;
  const model = setting && setting.model;

  if (!isRealKey) {
    return simulateRecognize(questions, cropMeta, mapping, sheetKey || ('sheet-' + Date.now()));
  }

  // 路径 1：结构化 JSON（qwen-vl 等遵循指令的 VLM）
  // 纯 OCR 转录模型（如 PaddleOCR-VL，模型名含 ocr/paddle）不会按指令输出 JSON，
  // 先试结构化路径只会白白多等一次 30s+ 的全图调用，直接走 OCR 转录路径
  const isOcrOnlyModel = /ocr|paddle/i.test(String(model || ''));
  if (!isOcrOnlyModel) {
    try {
      const prompt = buildPrompt(questions, cropMeta, mapping);
      const rawText = await callChat({ baseUrl, model, apiKey, systemPrompt: prompt,
        images: cropMeta.map(c => c.imageDataUrl) });
      const parsed = extractJson(rawText);
      const aiResults = parsed && Array.isArray(parsed.results) ? parsed.results : [];
      if (aiResults.length) {
        return {
          engine: model || 'qwen-vl-max', simulated: false,
          results: reconcile(cropMeta, mapping, aiResults),
        };
      }
    } catch (e) { /* 落到 OCR 路径 */ }
  }

  // 路径 2：OCR 转录（PaddleOCR-VL 等只转录不输出 JSON 的模型）
  try {
    return await recognizeWithOcr(questions, cropMeta, { baseUrl, model, apiKey });
  } catch (err) {
    // 路径 3：确定性模拟兜底
    const sim = simulateRecognize(questions, cropMeta, mapping, sheetKey || ('sheet-' + Date.now()));
    sim.error = 'AI 调用失败已降级为模拟识别: ' + err.message;
    return sim;
  }
}

/**
 * 识别学生信息切片（涂黑学号 + 手写学校/班级/姓名）。
 * 与判分识别共用同一套 LLM 配置；OCR 模型对该提示词能稳定返回 JSON。
 * @returns {Promise<object>} { student_no, name, school_class, class_name, school,
 *   recognized, confidence, simulated, engine, error? }
 */
async function recognizeStudentInfo({ adapter, teacherId, imageDataUrl }) {
  const setting = await adapter.one('SELECT * FROM llm_settings WHERE teacher_id = ?', [teacherId]);
  const apiKey = setting ? decryptKey(setting.key_cipher, setting.key_iv, setting.key_tag) : '';
  const isRealKey = apiKey && apiKey !== '***解密失败***' && !/^sk-test/i.test(apiKey) && apiKey.length >= 12;
  const baseUrl = setting && setting.base_url;
  const model = setting && setting.model;
  const prompt = [
    '这是答题卡的学生信息区（含涂黑的准考证号/学号，以及手写的学校、班级、姓名）。',
    '请逐列读出涂黑的数字得到完整学号，并转录手写的学校/班级与姓名。',
    '严格只输出一个 JSON 对象，不要 markdown 代码块、不要解释：',
    '{"student_no":"仅数字的学号","school":"学校名","class_name":"班级","name":"学生姓名"}',
    '无法识别的字段填空字符串。',
  ].join('\n');

  const empty = () => ({
    student_no: '', name: '', school_class: '', class_name: '', school: '',
    recognized: '', confidence: 0, simulated: !isRealKey, engine: isRealKey ? (model || 'ocr') : 'simulation',
  });

  if (!isRealKey || !imageDataUrl) return empty();

  try {
    const raw = await callOnce({ baseUrl, model, apiKey, prompt, imageDataUrl });
    const j = extractJson(raw);
    if (!j) throw new Error('学生信息返回无法解析为 JSON');
    const no = String(j.student_no || j.exam_no || j.admission_no || j.ticket_no || '')
      .replace(/[^\d]/g, '');
    const name = String(j.name || '').replace(/^姓名[:：]?/, '').trim();
    const school = String(j.school || '').trim();
    const className = String(j.class_name || j.klass || '').trim();
    const schoolClass = String(j.school_class || (school + className) || '').trim();
    return {
      student_no: no,
      name,
      school,
      class_name: className,
      school_class: schoolClass,
      recognized: String(raw || '').slice(0, 400),
      confidence: no ? 0.9 : 0.45,
      simulated: false,
      engine: String(model || 'ocr') + ' · OCR转录',
    };
  } catch (err) {
    const e = empty();
    e.error = '学生信息识别失败: ' + err.message;
    return e;
  }
}

module.exports = {
  recognize, recognizeStudentInfo, normPart, normQno, keyOf,
  qnoMatchInCrop, mapCropsToQuestions, reconcile, parseOmrText,
  parseGrade, normalizeErrors, transLines,
};
