/**
 * services/ai-vision.js — 多模态 AI 判分服务
 *
 * 学生信息切片与全部答题切图一次性提交给大模型，要求直出结构化 JSON：
 *   - 学生信息区读出学校、班级、姓名、学号；
 *   - 答题切图逐行转录作答原文并给出行坐标框，报告拼写与语法错误
 *     （附错误文字坐标），不检查标点，并按 rubric 打分。
 * 坐标统一为所在切图内 0–1000 归一化的 [x1,y1,x2,y2]。
 * 未配置有效 API Key 直接抛错提示配置；调用失败或返回无法解析时报错，
 * 不再降级为模拟识别。
 *
 * 选择题仍按题库标准答案自动核对（0/满分），主观题取模型分并截断到 0..满分。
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

function buildPrompt(questions, cropMeta, mapping, hasStudent) {
  const qList = questions.map((q, i) => ({
    idx: i + 1, part: normPart(q.part), q_no: normQno(q.q_no),
    q_type: q.q_type, channel: q.channel, per_score: q.per_score, rubric: q.rubric || undefined,
  }));
  const cList = cropMeta.map((c, i) => ({
    crop_index: i, part: normPart(c.part), q_no: normQno(c.qno), type: c.type,
    covers_questions: (mapping[i] && mapping[i].items || []).map(x => normQno(x.q.q_no)),
  }));
  const rules = [
    '你是严谨的阅卷识别助手。下面按顺序给出答题卡切图：' +
      (hasStudent ? '第 1 张为「学生信息区」，其后 ' : '') + cropMeta.length +
      ' 张为「答题区切图」，每张答题切图对应一道题或一组选择题，已标注 part 与题号。',
    '请识别并把结果严格只输出为一个 JSON 对象，不要任何解释文字、不要 markdown 代码块。',
    'JSON 格式：',
    '{"student":{"student_no":"仅数字的学号","name":"姓名","school":"学校/学院","class_name":"班级"},' +
      '"results":[{"crop_index":0,"part":"...","q_no":"...","recognized":"逐行转录的作答原文，行间用换行符",' +
      '"lines":[{"text":"该行原文","box":[x1,y1,x2,y2]}],"score":<0到该题满分之间的数>,"confidence":<0到1>,' +
      '"errors":[{"word":"错误原词或短语","suggest":"正确写法","type":"spelling或grammar","box":[x1,y1,x2,y2],"reason":"一句中文说明"}]}]}',
    '规则：',
    hasStudent
      ? '1) student 从学生信息区切图读出学号、学校、班级、姓名；涂黑的学号按填涂的数字格逐位读出；读不出的字段填空字符串。'
      : '1) 本次未提供学生信息区切图，student 各字段一律填空字符串。',
    '2) results 的 crop_index、part、q_no 必须与答题切图元数据逐字对应，按切图顺序每张一条。',
    '3) 选择题(choice/omr)：recognized 填学生涂选的选项字母；一张图覆盖多道选择题(如题号1-25)时按题号顺序拼接，如 "ABACD..."；score 填 0、errors 给空数组、lines 可省略。',
    '4) 主观题：recognized 按学生书写的物理行逐行转录，行与行之间用换行符分隔，不要合并段落；lines 与 recognized 的行一一对应，每行给出该行文字在所属切图中的位置。',
    '5) 所有 box 均为 [x1,y1,x2,y2] 整数，是该行/该词在所属切图内以左上角为原点、按切图宽高归一化到 0-1000 的坐标，例如 [120,340,560,410]。',
    '6) errors 报告两类错误：单词拼写错误(type=spelling)与语法错误(type=grammar，含时态、主谓一致、词形、搭配、句子成分缺失等)；word 逐字照抄学生写下的错误原文，语法错误可照抄含错误的最小短语（不超过 6 个词），box 指向该词或短语在切图中的精确位置，suggest 为正确写法，reason 用一句中文说明且禁止出现英文双引号；不要检查标点符号错误，不得输出标点类条目；没有错误时给空数组。',
    '7) score 按评分标准(rubric)与该题满分给 0..满分 的分值；空白作答时 recognized 为空串、score 为 0。',
    '8) 无法辨认时 confidence 给 0~0.3，并尽量给出合理推断。',
    '答题切图与题号对应（图片按数组顺序' + (hasStudent ? '，学生信息区切图不在 crop_index 编号内' : '') + '）：' + JSON.stringify(cList),
    '题目与评分信息：' + JSON.stringify(qList),
  ];
  return rules.join('\n');
}

function chatUrl(baseUrl) {
  return String(baseUrl || 'https://api.deepseek.com')
    .replace(/\/+$/, '') + '/chat/completions';
}

// 单次 AI 调用超时：整卡多切图一次性提交并输出带坐标的 JSON，输出量大，给足余量
const AI_CALL_TIMEOUT_MS = Number(process.env.AI_CALL_TIMEOUT_MS) || 180000;

/** 结构化 JSON 调用：学生信息 + 全部答题切图一次性提交 */
async function callChat({ baseUrl, model, apiKey, systemPrompt, images }) {
  const content = [{ type: 'text', text: systemPrompt }];
  for (const dataUrl of images) {
    content.push({ type: 'image_url', image_url: { url: dataUrl, detail: 'high' } });
  }
  const useModel = model || 'deepseek-flash';
  const body = {
    model: useModel,
    messages: [{ role: 'user', content }],
    temperature: 0, max_tokens: 12000,
  };
  // DeepSeek 官方：思考模式默认开启，会吞掉输出额度且忽略 temperature；
  // 结构化直出任务关闭思考并强制 JSON Object 输出，保证可解析。
  if (/deepseek/i.test(useModel)) {
    body.thinking = { type: 'disabled' };
    body.response_format = { type: 'json_object' };
  }
  const resp = await fetch(chatUrl(baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify(body),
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

/** 归一化坐标框：必须为 4 个有限数，收敛到 0–1000 整数 */
function normBox(b) {
  if (!Array.isArray(b) || b.length !== 4) return null;
  const v = b.map(Number);
  if (!v.every(x => isFinite(x))) return null;
  return v.map(x => Math.min(1000, Math.max(0, Math.round(x))));
}

/** 模型返回的逐行转录 → [{text, box}]；无 lines 时按 recognized 拆行、box 为空 */
function normalizeLines(list, recognized) {
  const arr = Array.isArray(list) && list.length ? list : null;
  if (!arr) {
    return String(recognized || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      .map(t => ({ text: t, box: null }));
  }
  const out = [];
  for (const l of arr) {
    if (!l || typeof l !== 'object') continue;
    const text = String(l.text || l.line || '').trim();
    if (!text) continue;
    out.push({ text, box: normBox(l.box || l.bbox) });
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * 归一化错误清单（拼写+语法）：type 缺省按 spelling；box 为词/短语级坐标，
 * 缺失时由前端按行兜底定位。line 为该词命中的转录行号（从 1 起），命中不了给 0。
 */
function normalizeErrors(list, lineTexts) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const word = String(e.word || e.original || '').trim();
    if (!word) continue;
    const wl = word.toLowerCase();
    let line = 0;
    for (let i = 0; i < lineTexts.length; i++) {
      if (String(lineTexts[i] || '').toLowerCase().indexOf(wl) >= 0) { line = i + 1; break; }
    }
    out.push({
      word,
      suggest: String(e.suggest || e.correction || '').trim(),
      type: String(e.type || '').toLowerCase() === 'grammar' ? 'grammar' : 'spelling',
      reason: String(e.reason || e.explain || '').trim(),
      box: normBox(e.box || e.bbox),
      line,
    });
    if (out.length >= 60) break;
  }
  return out;
}

/** 学生信息 JSON → 结构化字段（清洗非数字学号与噪声字符） */
function normalizeStudent(j) {
  const d = j && typeof j === 'object' ? j : {};
  const no = String(d.student_no || d.exam_no || d.admission_no || d.ticket_no || '').replace(/[^\d]/g, '');
  const name = String(d.name || '').replace(/^姓名[:：]?/, '').replace(/[^\u4e00-\u9fa5A-Za-z·]/g, '').slice(0, 12);
  const school = String(d.school || d.college || '').trim().slice(0, 40);
  const class_name = String(d.class_name || d.klass || d.class || '').trim().slice(0, 40);
  return {
    student_no: no,
    name,
    school,
    class_name,
    school_class: (school + class_name) || '',
    recognized: JSON.stringify(d).slice(0, 400),
    confidence: no ? 0.9 : (name ? 0.6 : 0.2),
  };
}

/** 按 part+qno 与题库标准答案核对：选择题自动判 0/满分，主观题取模型分并附行/词坐标 */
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
        if (!isFinite(sc)) sc = 0;
        out.score = Math.min(out.per_score, Math.max(0, Math.round(sc * 10) / 10));
        const lines = normalizeLines(r.lines, recognized);
        if (lines.length) out.lines = lines;
        const errs = normalizeErrors(r.errors, lines.length ? lines.map(l => l.text) : []);
        if (errs.length) out.errors = errs;
      }
      results.push(out);
    });
  });
  return results;
}

/**
 * 整卡一次性识别判分：学生信息切片 + 答题切图 → 一次 JSON 调用。
 * @param studentCrop 学生信息切片（首读冻结后传 null，则本卡学生字段来自冻结记录）
 * @throws Error(code='NO_API_KEY') 未配置有效 API Key；其余为调用/解析失败
 */
async function recognize({ adapter, teacherId, questions, cropMeta, studentCrop }) {
  const mapping = mapCropsToQuestions(questions, cropMeta);
  const setting = await adapter.one('SELECT * FROM llm_settings WHERE teacher_id = ?', [teacherId]);
  const apiKey = setting ? decryptKey(setting.key_cipher, setting.key_iv, setting.key_tag) : '';
  const isRealKey = apiKey && apiKey !== '***解密失败***' && !/^sk-test$/i.test(apiKey) && apiKey.length >= 12;
  if (!isRealKey) {
    const err = new Error('未配置有效的 AI API Key，请先在「设置」中填写大模型 API Key 后再提交识别');
    err.code = 'NO_API_KEY';
    throw err;
  }
  const baseUrl = setting && setting.base_url;
  const model = setting && setting.model;
  const hasStudent = !!(studentCrop && studentCrop.imageDataUrl);
  const prompt = buildPrompt(questions, cropMeta, mapping, hasStudent);
  const images = (hasStudent ? [studentCrop.imageDataUrl] : []).concat(cropMeta.map(c => c.imageDataUrl));

  let parsed = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
    try {
      const rawText = await callChat({ baseUrl, model, apiKey, systemPrompt: prompt, images });
      const j = extractJson(rawText);
      if (j && Array.isArray(j.results) && j.results.length) parsed = j;
      else lastErr = new Error('模型返回内容无法解析为规定 JSON');
    } catch (e) { lastErr = e; }
  }
  if (!parsed) {
    throw new Error('AI 识别失败：' + ((lastErr && lastErr.message) || '未知错误'));
  }

  const engine = String(model || 'deepseek-flash');
  return {
    engine,
    results: reconcile(cropMeta, mapping, parsed.results),
    studentInfo: hasStudent ? Object.assign(normalizeStudent(parsed.student), { engine }) : null,
  };
}

module.exports = {
  recognize, normPart, normQno, keyOf,
  qnoMatchInCrop, mapCropsToQuestions, reconcile,
};
