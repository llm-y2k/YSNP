import { readFileSync } from 'node:fs';

// 从已核对过的四级真题 TSV 读取示例数据，避免手抄串列
const src = readFileSync('E:/Dev/YSNP/docs/CET4-题目录入示例.tsv', 'utf-8');
const lines = src.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
function parseLine(line) {
  const out = []; let cur = ''; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === '\t' && !inQ) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur); return out;
}
const rawRows = lines.slice(1).map(parseLine);
const dataRows = rawRows.map(cols => {
  const r = [...cols];
  r[5] = Number(r[5]); // F 小题数
  r[6] = Number(r[6]); // G 每题分
  return r;
});
const dataEnd = 2 + dataRows.length; // 数据从第3行起

const styles = {
  title: { bold: true, size: 13, fill: '#4472C4', color: '#FFFFFF', align: 'left', valign: 'center' },
  th: { bold: true, fill: '#4472C4', color: '#FFFFFF', align: 'center', valign: 'center', wrap: true, border: 'thin' },
  sample: { fill: '#FFFBE6', wrap: true, valign: 'top' },
  numSample: { fill: '#FFFBE6', align: 'right', valign: 'top', format: '0.##' },
  total: { bold: true, fill: '#D9E2F3', align: 'center', valign: 'center' },
  totalNum: { bold: true, fill: '#D9E2F3', align: 'right', valign: 'center', format: '0.##' },
  sec: { bold: true, fill: '#D9E2F3', color: '#2F5597', valign: 'center' },
  note: { wrap: true, valign: 'top', border: { bottom: 'thin' } },
  keyname: { bold: true, valign: 'top', border: { bottom: 'thin' } },
  cellc: { align: 'center', valign: 'top', border: { bottom: 'thin' } },
};

const typeList = ['单项选择', '词汇填空', '阅读简答', '书面表达', '翻译'];

const colDefs = [
  ['A', 'Part', 'part', '是', '文本', 'Part 分组名，如 Part I 写作 / Part II 听力；相同 Part 自动分组并显示小计。'],
  ['B', 'Section', 'section', '否', '文本', 'Part 内小节，如 Section A / Section B；无小节填 —。'],
  ['C', '题号范围', 'q_range', '是', '文本', '局部或全局题号：1-7、26-35、1，或逗号分隔的离散号 2,4,6；与 Part 组成复合键。'],
  ['D', '题型', 'type', '是', '枚举', '单项选择 / 词汇填空 / 阅读简答 / 书面表达 / 翻译；判分通道由此自动推导，不单独填写。'],
  ['E', '题干 / 题目说明', 'stem', '是', '文本', '题干原文或题目说明，作为切图定位与模型判分的题目标识。'],
  ['F', '小题数', 'count', '是', '数字', '小题数量；作文 / 翻译固定为 1。'],
  ['G', '每题分', 'per_score', '是', '数字', '每小题分值，可含小数（如 0.5）。'],
  ['H', '答案 / 参考', 'answer_key', '条件', '文本', '选择题 1:A 2:C；填空 ① x ② y（/ 表一空多答）；简答逐行要点；作文 / 翻译填参考范文或译文。'],
  ['I', '评分细则', 'rubric_text', '是', '文本', '判分依据；作文 / 翻译配合行内展开的评分子表（维度 / 定档 / 采分点）使用。'],
];

const rule = (name, text) => [null, { v: name, style: 'keyname' }, null, null, null, { v: text, style: 'note' }];

export default {
  sheets: [
    {
      name: '题目录入',
      styles,
      rows: [
        [{ v: '题目录入表 · 以下为示例数据（大学英语四级真题），可直接覆盖删除；列顺序与原型第 2 步粘贴框完全一致，请勿增删列', style: 'title' }, null, null, null, null, null, null, null, null],
        ['Part', 'Section', '题号范围', '题型', '题干 / 题目说明', '小题数', '每题分', '答案 / 参考', '评分细则'].map(v => ({ v, style: 'th' })),
        ...dataRows.map(cols => cols.map((v, ci) => ({ v, style: (ci === 5 || ci === 6) ? 'numSample' : 'sample' }))),
        [
          { v: '合计（示例）', style: 'total' }, null, null, null,
          { v: 'Σ大题分（小题数×每题分）=', style: 'total' },
          { f: `=SUMPRODUCT(F3:F${dataEnd},G3:G${dataEnd})`, style: 'totalNum' },
          { v: '分', style: 'total' }, { v: '须等于第 1 步所设满分', style: 'total' }, null,
        ],
      ],
      merges: ['A1:I1'],
      freeze: { rows: 2, cols: 0 },
      filter: `A2:I${dataEnd}`,
      columns: {
        A: 17, B: 13, C: 12, D: 13, E: 42, F: 9, G: 9, H: 46, I: 50,
      },
      rowHeights: { '1': 30, '2': 24 },
      validations: [{ range: 'D3:D200', list: typeList }],
    },
    {
      name: '填写说明',
      styles,
      rows: [
        [{ v: '题目录入模板 · 填写说明（支持多 Part / Section，题号可局部或全局编号）', style: 'title' }, null, null, null, null, null],
        [{ v: '一、列结构（9 列固定顺序，勿增删；与原型粘贴框逐列对应）', style: 'sec' }, null, null, null, null, null],
        ['列序', '列名', '对应字段', '必填', '类型', '填写规范'].map(v => ({ v, style: 'th' })),
        ...colDefs.map(row => [
          { v: row[0], style: 'cellc' }, { v: row[1], style: 'keyname' },
          { v: row[2], style: 'cellc' }, { v: row[3], style: 'cellc' },
          { v: row[4], style: 'cellc' }, { v: row[5], style: 'note' },
        ]),
        [{ v: '二、题号范围写法', style: 'sec' }, null, null, null, null, null],
        rule('局部编号', '写作写 1、翻译写 1——各 Part 独立编号，靠 (Part, 题号范围) 复合键区分，不会与听力第 1 题冲突。'),
        rule('连续区间', '1-7、8-15、26-35 表示连续题号；小题数须与区间长度一致。'),
        rule('离散题号', '2,4,6 表示不连续题号；小题数须与列出的个数一致。'),
        [{ v: '三、题型 → 判分通道（系统自动推导，勿手填）', style: 'sec' }, null, null, null, null, null],
        rule('单项选择', 'OMR 涂卡识别（本地完成，不调用模型）。'),
        rule('填空 / 简答', '多模态读图判分（脱敏答题区切图送模型）。'),
        rule('作文 / 翻译', '多模态 rubric 判分（定档或维度评分）。'),
        [{ v: '四、评分细则的四种模式（在原型表格点行号展开子表编辑）', style: 'sec' }, null, null, null, null, null],
        rule('按答案键', '客观题按 H 列答案键逐题比对给分。'),
        rule('维度加分', '子表列：维度名称 / 满分 / 评分描述，各维度分相加 = 大题分（作文常用）。'),
        rule('定档评分', '如 14 / 11 / 8 / 5 / 2 档，最高档 ≤ 大题分，档次分不相加（写作 / 翻译）。'),
        rule('采分点', '按核心信息点逐点核对，只判断信息完整度，不逐点加总。'),
        [{ v: '五、分值守恒与导入', style: 'sec' }, null, null, null, null, null],
        rule('三重守恒', '小题数×每题分=大题分；Σ大题分=第 1 步满分；Σ维度分=作文 / 翻译大题分；不满足无法进入下一步。'),
        rule('导入方式', 'Excel 中选中 A2:I10 区域整块复制 → 原型粘贴框；或下载原型内的 TSV 模板填写后粘贴。'),
        rule('公式 / 推导列', '大题分、判分通道由系统重算，导入时不接收这两列的值。'),
      ],
      columns: { A: 7, B: 22, C: 16, D: 9, E: 12, F: 72 },
      merges: ['A1:F1', 'A2:F2', 'A13:F13', 'A17:F17', 'A21:F21', 'A26:F26'],
    },
  ],
};
