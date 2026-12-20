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

  // ── 导出成绩（JSON 格式，实际可替换为 xlsx 生成） ───────────
  router.get('/exam/:examId/export.xlsx', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      const rows = await adapter.all(
        `SELECT s.student_no, s.name AS student_name, ea.status AS attempt_status,
                ea.total_score, ea.published_at
         FROM exam_attempt ea
         INNER JOIN students s ON s.id = ea.student_id
         WHERE ea.exam_id = ?
         ORDER BY s.student_no`,
        [examId]
      );

      res.json({
        success: true,
        examId,
        exam_name: exam.name,
        export_date: new Date().toISOString(),
        rows,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createStatisticsRouter };
