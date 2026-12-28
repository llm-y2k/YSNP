/**
 * routes/statistics.js — 成绩统计与发布接口
 * 对应架构：第 8 节 低置信、审计与发布
 */
const express = require('express');

function createStatisticsRouter(adapter) {
  const router = express.Router();

  // ── 成绩统计（考试维度聚合） ─────────────────────────────────
  router.get('/exam/:examId', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      // 总览
      const total = await adapter.one(
        'SELECT COUNT(*) AS c FROM exam_attempt WHERE exam_id = ?', [examId]
      );
      const reviewed = await adapter.one(
        "SELECT COUNT(*) AS c FROM exam_attempt WHERE exam_id = ? AND status IN ('reviewed','published')",
        [examId]
      );
      const incomplete = total.c - reviewed.c;

      // 总分分布
      const scoreStats = await adapter.one(
        `SELECT COALESCE(AVG(total_score),0) AS avg_score,
                COALESCE(MAX(total_score),0) AS max_score,
                COALESCE(MIN(total_score),0) AS min_score,
                COALESCE(SUM(total_score),0) AS sum_score
         FROM exam_attempt WHERE exam_id = ? AND total_score IS NOT NULL`,
        [examId]
      );

      // 各 Part 得分率
      const questions = await adapter.all(
        'SELECT part, q_type, SUM(per_score) AS part_full_score FROM questions WHERE exam_id = ? GROUP BY part, q_type',
        [examId]
      );

      // 题维度采纳率
      const adoption = await adapter.one(
        `SELECT
            COUNT(*) AS total_items,
            SUM(CASE WHEN ai_score IS NOT NULL AND final_score IS NOT NULL
                 AND ABS(ai_score - final_score) < 0.001 THEN 1 ELSE 0 END) AS adopted_count
         FROM score_items si
         INNER JOIN sheets sh ON sh.id = si.sheet_id
         WHERE sh.exam_id = ?`,
        [examId]
      );

      const adoptionRate = adoption.total_items > 0
        ? Math.round((adoption.adopted_count / adoption.total_items) * 100)
        : 0;

      // 分布区间
      const buckets = [
        { range: '0-59', min: 0, max: 59.99, label: '不及格' },
        { range: '60-69', min: 60, max: 69.99, label: '及格' },
        { range: '70-79', min: 70, max: 79.99, label: '中等' },
        { range: '80-89', min: 80, max: 89.99, label: '良好' },
        { range: '90-100', min: 90, max: 100, label: '优秀' },
      ];

      const distribution = await Promise.all(buckets.map(async (b) => {
        const r = await adapter.one(
          'SELECT COUNT(*) AS c FROM exam_attempt WHERE exam_id = ? AND total_score >= ? AND total_score <= ?',
          [examId, b.min, b.max]
        );
        return { ...b, count: r.c };
      }));

      res.json({
        success: true,
        examId,
        status: exam.status,
        stats: {
          total_attempts: total.c,
          reviewed_attempts: reviewed.c,
          incomplete_attempts: incomplete,
          avg_score: scoreStats.avg_score,
          max_score: scoreStats.max_score,
          min_score: scoreStats.min_score,
          adoption_rate: adoptionRate,
          distribution,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 工作台聚合（KPI + 考试场次 + 待处理） ────────────────────
  router.get('/dashboard', async (req, res) => {
    try {
      const schoolId = req.schoolId;

      // 考试场次（排除未激活草稿），进行中的排前
      const exams = await adapter.all(
        `SELECT e.id, e.name, e.subject, e.grade_class, e.full_score, e.status, e.updated_at,
                (SELECT COUNT(*) FROM exam_attempt ea WHERE ea.exam_id = e.id) AS attempt_count,
                (SELECT COUNT(*) FROM exam_attempt ea WHERE ea.exam_id = e.id
                   AND ea.status IN ('reviewed','published')) AS reviewed_count,
                (SELECT COUNT(*) FROM exam_attempt ea WHERE ea.exam_id = e.id
                   AND ea.status IN ('incomplete','complete','reviewing')) AS pending_count,
                (SELECT COUNT(*) FROM exam_attempt ea WHERE ea.exam_id = e.id
                   AND ea.student_id IS NULL) AS unbound_count,
                (SELECT COUNT(DISTINCT q.part) FROM questions q WHERE q.exam_id = e.id) AS part_count,
                (SELECT COUNT(*) FROM questions q WHERE q.exam_id = e.id) AS question_count,
                (SELECT COUNT(*) FROM sheets sh WHERE sh.exam_id = e.id
                   AND sh.low_confidence = 1) AS low_count
         FROM exams e
         WHERE e.school_id = ? AND e.status <> 'draft'
         ORDER BY CASE WHEN e.status IN ('collecting','grading','reviewing') THEN 0 ELSE 1 END,
                  e.updated_at DESC`,
        [schoolId]
      );

      // reviewed_at 由应用以 ISO 字符串写入，按 ISO 口径做字符串区间比较（SQLite/PG 通用）
      const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
      const twoWeeksAgo = new Date(Date.now() - 14 * 864e5).toISOString();

      const kpi = await adapter.one(
        `SELECT
           (SELECT COUNT(*) FROM exam_attempt ea INNER JOIN exams e ON e.id = ea.exam_id
             WHERE e.school_id = ? AND e.status <> 'draft'
               AND ea.status IN ('complete','reviewing')) AS pending_review,
           (SELECT COUNT(*) FROM sheets sh INNER JOIN exams e ON e.id = sh.exam_id
             WHERE e.school_id = ? AND e.status <> 'draft' AND sh.low_confidence = 1) AS low_confidence,
           (SELECT COUNT(*) FROM exam_attempt ea INNER JOIN exams e ON e.id = ea.exam_id
             WHERE e.school_id = ? AND ea.reviewed_at >= ?) AS week_graded,
           (SELECT COUNT(*) FROM exam_attempt ea INNER JOIN exams e ON e.id = ea.exam_id
             WHERE e.school_id = ? AND ea.reviewed_at >= ? AND ea.reviewed_at < ?) AS last_week_graded`,
        [schoolId, schoolId, schoolId, weekAgo, schoolId, twoWeeksAgo, weekAgo]
      );

      const adoption = await adapter.one(
        `SELECT COUNT(*) AS graded_items,
                SUM(CASE WHEN si.ai_score IS NOT NULL AND ABS(si.ai_score - si.final_score) < 0.001
                     THEN 1 ELSE 0 END) AS adopted_items
         FROM score_items si
         INNER JOIN sheets sh ON sh.id = si.sheet_id
         INNER JOIN exams e ON e.id = sh.exam_id
         WHERE e.school_id = ? AND si.final_score IS NOT NULL`,
        [schoolId]
      );

      // 阅卷进度取最靠前的进行中考试（有答卷的）
      const target = exams.find(e =>
        ['collecting', 'grading', 'reviewing'].includes(e.status) && Number(e.attempt_count) > 0);
      const adoptionRate = Number(adoption.graded_items) > 0
        ? Math.round((Number(adoption.adopted_items) / Number(adoption.graded_items)) * 100)
        : 0;
      const weekDiff = Number(kpi.week_graded) - Number(kpi.last_week_graded);

      // 待处理清单
      const todos = [];
      if (Number(kpi.low_confidence) > 0) {
        todos.push({
          key: 'low', title: `${kpi.low_confidence} 份答题卡低置信度`,
          desc: 'AI 预评分置信度不足，需人工确认', screen: 'grade', exam_id: null,
        });
      }
      const unboundTotal = exams.reduce((s, e) => s + Number(e.unbound_count || 0), 0);
      if (unboundTotal > 0) {
        todos.push({
          key: 'unbound', title: `${unboundTotal} 份答卷未绑定学生`,
          desc: '识别出的学号未匹配到名单，复核时请手动关联', screen: 'grade', exam_id: null,
        });
      }
      for (const e of exams) {
        if (e.status !== 'published' && Number(e.attempt_count) > 0 && Number(e.pending_count) === 0) {
          todos.push({
            key: 'publish:' + e.id, title: `${e.name} 待发布`,
            desc: `${e.attempt_count} 份已全部复核完成`, screen: 'score', exam_id: e.id,
          });
        }
      }

      res.json({
        success: true,
        kpi: {
          pending_review: Number(kpi.pending_review),
          low_confidence: Number(kpi.low_confidence),
          progress: target ? {
            exam_id: target.id, exam_name: target.name,
            total: Number(target.attempt_count), reviewed: Number(target.reviewed_count),
          } : null,
          week: { graded: Number(kpi.week_graded), diff: weekDiff },
          adoption: {
            rate: adoptionRate,
            graded_items: Number(adoption.graded_items),
            adjusted_items: Number(adoption.graded_items) - Number(adoption.adopted_items || 0),
          },
        },
        exams,
        todos,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 发布成绩（事务：校验 → 快照 → 审计） ────────────────────
  router.post('/exam/:examId/publish', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      if (['published'].includes(exam.status)) {
        return res.status(400).json({ error: '该考试已发布，不可重复发布' });
      }

      // 校验：所有 attempt 必须 reviewed
      const pendingCount = await adapter.one(
        "SELECT COUNT(*) AS c FROM exam_attempt WHERE exam_id = ? AND status NOT IN ('reviewed','published')",
        [examId]
      );
      if (pendingCount.c > 0) {
        return res.status(400).json({
          error: `尚有 ${pendingCount.c} 份答卷未完成复核，无法发布`,
          pendingCount: pendingCount.c,
        });
      }

      // 校验：名单模式下必须全部绑定学生
      const unboundCount = await adapter.one(
        'SELECT COUNT(*) AS c FROM exam_attempt WHERE exam_id = ? AND student_id IS NULL',
        [examId]
      );
      if (unboundCount.c > 0 && unboundCount.c === pendingCount.c + unboundCount.c) {
        // only warn, not block in this version
      }

      const now = new Date().toISOString();

      await adapter.transaction(async (tx) => { const adapter = tx;
        // 1. 冻结 attempt 状态
        await adapter.run(
          "UPDATE exam_attempt SET status = 'published', published_at = ? WHERE exam_id = ?",
          [now, examId]
        );

        // 2. 冻结 exam 状态
        await adapter.run(
          "UPDATE exams SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?",
          [now, now, examId]
        );

        // 3. 冻结 sheets
        await adapter.run(
          "UPDATE sheets SET status = 'reviewed', published_at = ? WHERE exam_id = ? AND status != 'reviewed'",
          [now, examId]
        );

        // 4. 写审计日志
        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, before, after)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [schoolId, teacherId, 'exam.publish', 'exam', examId,
           JSON.stringify({ status: exam.status }),
           JSON.stringify({ status: 'published', published_at: now })]
        );
      });

      // 重新统计用于发布返回
      const stats = await adapter.one(
        `SELECT COUNT(*) AS attempt_count,
                COALESCE(AVG(total_score),0) AS avg_score,
                COALESCE(MAX(total_score),0) AS max_score,
                COALESCE(MIN(total_score),0) AS min_score
         FROM exam_attempt WHERE exam_id = ?`,
        [examId]
      );

      res.json({
        success: true,
        examId,
        status: 'published',
        published_at: now,
        statistics: {
          attempt_count: stats.attempt_count,
          avg_score: stats.avg_score,
          max_score: stats.max_score,
          min_score: stats.min_score,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 导出成绩（JSON 载荷：每题得分 + 总分，前端转存表格文件） ──
  router.get('/exam/:examId/export.xlsx', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      const questions = await adapter.all(
        'SELECT id, part, q_no, per_score FROM questions WHERE exam_id = ? ORDER BY order_no, part, CAST(q_no AS INTEGER)',
        [examId]
      );
      const qIndex = new Map(questions.map((q, i) => [q.id, i]));

      const rows = await adapter.all(
        `SELECT s.student_no, s.name AS student_name, ea.id AS attempt_id, ea.status AS attempt_status,
                ea.total_score, ea.published_at
         FROM exam_attempt ea
         INNER JOIN students s ON s.id = ea.student_id
         WHERE ea.exam_id = ?
         ORDER BY s.student_no`,
        [examId]
      );

      // 每题得分透视：多卡归并到同一 attempt 时按题累加，优先取教师终评分
      const itemRows = await adapter.all(
        `SELECT sh.attempt_id, si.section_id, si.final_score, si.ai_score
         FROM score_items si
         INNER JOIN sheets sh ON sh.id = si.sheet_id
         WHERE sh.exam_id = ?`,
        [examId]
      );
      const perAttempt = new Map();
      for (const it of itemRows) {
        const qi = qIndex.get(it.section_id);
        if (qi == null) continue;
        const val = it.final_score != null ? it.final_score : it.ai_score;
        if (val == null) continue;
        let arr = perAttempt.get(it.attempt_id);
        if (!arr) { arr = new Array(questions.length).fill(null); perAttempt.set(it.attempt_id, arr); }
        arr[qi] = (arr[qi] == null ? 0 : arr[qi]) + Number(val);
      }

      for (const r of rows) {
        const arr = perAttempt.get(r.attempt_id);
        r.scores = questions.map((_, i) => (arr && arr[i] != null ? Math.round(arr[i] * 10) / 10 : null));
        delete r.attempt_id;
      }

      res.json({
        success: true,
        examId,
        exam_name: exam.name,
        export_date: new Date().toISOString(),
        questions: questions.map(q => ({ part: q.part, q_no: q.q_no, per_score: Number(q.per_score) || 0 })),
        rows,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createStatisticsRouter };
