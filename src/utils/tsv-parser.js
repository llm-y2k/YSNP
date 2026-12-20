/**
 * utils/tsv-parser.js — TSV / 多行文本解析工具
 * 支持 Excel 复制的 7 列格式：
 *   Part / 题号 / 题型 / 答案 / 单题分 / 题干 / 评分要点
 */

/**
 * 解析 TSV 字符串为题目数组
 * @param {string} tsvText
 * @returns {{ questions: Array, errors: Array }}
 */
function parseTsv(tsvText) {
  const lines = tsvText.split('\n').filter((l) => l.trim());
  if (lines.length === 0) return { questions: [], errors: [] };

  // 尝试识别表头行
  let startIdx = 0;
  if (lines[0].toLowerCase().includes('part') || lines[0].includes('题号')) {
    startIdx = 1;
  }

  const questions = [];
  const errors = [];

  for (let i = startIdx; i < lines.length; i++) {
    const raw = lines[i];
    const fields = raw.split('\t').map((f) => f.trim().replace(/\r/g, ''));

    // 补齐 7 列
    while (fields.length < 7) fields.push('');
    const [part, qNo, qType, answer, perScore, stem, rubric] = fields;

    const rowNo = i + 1; // 1-based row number

    if (!part) {
      errors.push({ row: rowNo, field: 'part', error: 'Part 不能为空' });
      continue;
    }
    if (!qNo) {
      errors.push({ row: rowNo, field: 'q_no', error: '题号不能为空' });
      continue;
    }

    // 题型归一化
    let normalizedType;
    if (['选择题', 'choice', '客观', '填空'].includes(qType)) {
      normalizedType = 'choice';
    } else if (['主观题', 'subjective', '作文', '翻译', '简答'].includes(qType)) {
      normalizedType = 'subjective';
    } else {
      errors.push({ row: rowNo, field: 'q_type', error: `题型 "${qType}" 无法识别` });
      continue;
    }

    // 分值
    const perScoreNum = parseFloat(perScore);
    if (isNaN(perScoreNum) || perScoreNum <= 0) {
      errors.push({ row: rowNo, field: 'per_score', error: `单题分 "${perScore}" 无效` });
      continue;
    }

    const channel = normalizedType === 'choice' ? 'omr' : 'multimodal';

    questions.push({
      part,
      q_no: qNo,
      q_type: normalizedType,
      answer: answer || null,
      per_score: perScoreNum,
      stem: stem || null,
      rubric: rubric || null,
      channel,
    });
  }

  return { questions, errors };
}

/**
 * 生成 7 列 TSV 导入模板
 * @returns {string}
 */
function generateTemplate() {
  const headers = ['Part', '题号', '题型', '答案', '单题分', '题干(可选填写)', '评分要点(可选填写)'];
  const examples = [
    ['Part 1', '1', '主观题', '', '15', '写一篇关于"科技改变生活"的英语短文', '内容切题、结构完整、语法准确、词汇丰富'],
    ['Part 2', '1', '选择题', 'A', '1', 'What does the man mean?', ''],
    ['Part 2', '2', '选择题', 'B', '1', 'Where is the lecture usually held?', ''],
    ['Part 3', '26', '主观题', '', '2', '根据文章判断正误', ''],
    ['Part 4', '56', '主观题', '', '15', '将中文翻译成英文', '核心信息点各 1 分，表达流畅加 1 分'],
  ];

  const rows = [headers, ...examples];
  return rows
    .map((r) => r.map((v) => String(v ?? '').replace(/\t/g, ' ').replace(/\n/g, ' '))
    .join('\t'))
    .join('\n');
}

module.exports = { parseTsv, generateTemplate };
