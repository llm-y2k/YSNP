/**
 * routes/attempts.js — 答卷（exam_attempt）复核与状态管理接口
 */
const express = require('express');

function createAttemptsRouter(adapter) {
  const router = express.Router();

  // ── 按考试列出答卷（可筛选） ────────────────────────────────────
  router.get('/exam/:examId', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const filter = req.query.filter || 'all';

      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      let whereClause = 'WHERE ea.exam_id = ?';
      const params = [examId];

      if (filter === 'incomplete') {
        whereClause += " AND ea.status = 'incomplete'";
      } else if (filter === 'reviewed') {
        whereClause += " AND ea.status IN ('reviewing','reviewed')";
      } else if (filter === 'all') {
        // no extra filter
      }

      const attempts = await adapter.all(
        `SELECT ea.*, s.student_no, s.name AS student_name,
                (SELECT COUNT(*) FROM sheets sh WHERE sh.attempt_id = ea.id) AS sheet_count,
                (SELECT COUNT(*) FROM sheets sh WHERE sh.attempt_id = ea.id AND sh.status = 'awaiting_upload') AS missing_count
         FROM exam_attempt ea
         LEFT JOIN students s ON s.id = ea.student_id
         ${whereClause}
         ORDER BY ea.attempt_no`,
        params
      );

      res.json({ success: true, attempts, examId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 创建/预生成答卷（按名单） ─────────────────────────────────
  router.post('/exam/:examId', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      const students = await adapter.all(
        `SELECT s.id, s.student_no, s.name FROM students s
         INNER JOIN exam_students es ON es.student_id = s.id
         WHERE es.exam_id = ?`,
        [examId]
      );

      let created = 0;
      if (students.length > 0) {
        await adapter.transaction(async (tx) => { const adapter = tx;
          for (const s of students) {
            const existing = await adapter.one(
              'SELECT id FROM exam_attempt WHERE exam_id = ? AND student_id = ?',
              [examId, s.id]
            );
            if (!existing) {
              await adapter.run(
                'INSERT INTO exam_attempt (exam_id, student_id, attempt_no, status, card_count) VALUES (?, ?, 1, ?, ?)',
                [examId, s.id, 'incomplete', exam.card_count || 1]
              );
              created++;
            }
          }
        });
      }

      res.status(201).json({ success: true, created, total: students.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 读取单个答卷详情（含所有 sheet 与 score_items） ───────────
  router.get('/:attemptId/grading', async (req, res) => {
    try {
      const attemptId = Number(req.params.attemptId);
      const schoolId = req.schoolId;

      const attempt = await adapter.one(
        `SELECT ea.*, e.full_score, e.status AS exam_status, s.name AS student_name, s.student_no
         FROM exam_attempt ea
         INNER JOIN exams e ON e.id = ea.exam_id
         LEFT JOIN students s ON s.id = ea.student_id
         WHERE ea.id = ? AND e.school_id = ?`,
        [attemptId, schoolId]
      );
      if (!attempt) return res.status(404).json({ error: '答卷不存在' });

      const sheets = await adapter.all(
        `SELECT sh.*, q.part, q.q_no, q.q_type, q.per_score
         FROM sheets sh
         LEFT JOIN questions q ON q.exam_id = sh.exam_id
         WHERE sh.attempt_id = ?
         ORDER BY sh.id`,
        [attemptId]
      );

      res.json({ success: true, attempt, sheets });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 标记缺考（记 0 分并写审计） ──────────────────────────────
  router.post('/:attemptId/mark-absent', async (req, res) => {
    try {
      const attemptId = Number(req.params.attemptId);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const attempt = await adapter.one('SELECT * FROM exam_attempt WHERE id = ?', [attemptId]);
      if (!attempt) return res.status(404).json({ error: '答卷不存在' });

      const exam = await adapter.one('SELECT school_id FROM exams WHERE id = ?', [attempt.exam_id]);
      if (!exam || exam.school_id !== schoolId) {
        return res.status(403).json({ error: '无权操作该答卷' });
      }

      await adapter.transaction(async (tx) => { const adapter = tx;
        const now = new Date().toISOString();
        await adapter.run(
          "UPDATE exam_attempt SET status = 'reviewed', total_score = 0, missing_cards = ? WHERE id = ?",
          [JSON.stringify({ absent: true, reason: 'mark_absent' }), attemptId]
        );
        await adapter.run(
          'INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [schoolId, teacherId, 'exam.mark_absent', 'exam_attempt', attemptId,
           JSON.stringify({ total_score: attempt.total_score, status: attempt.status }),
           JSON.stringify({ total_score: 0, status: 'reviewed' })]
        );
      });

      res.json({ success: true, attemptId, message: '已标记为缺考，记 0 分' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 重新绑定学生（身份兜底/合并临时答卷） ─────────────────────
  router.post('/:attemptId/rebind', async (req, res) => {
    try {
      const attemptId = Number(req.params.attemptId);
      const schoolId = req.schoolId;
      const { student_id } = req.body;

      const attempt = await adapter.one('SELECT * FROM exam_attempt WHERE id = ?', [attemptId]);
      if (!attempt) return res.status(404).json({ error: '答卷不存在' });

      const exam = await adapter.one('SELECT school_id, status FROM exams WHERE id = ?', [attempt.exam_id]);
      if (!exam || exam.school_id !== schoolId) {
        return res.status(403).json({ error: '无权操作该答卷' });
      }
      if (exam.status === 'published') {
        return res.status(400).json({ error: '已发布的考卷答卷不可重绑学生' });
      }

      const student = await adapter.one(
        'SELECT id, student_no, name FROM students WHERE id = ? AND school_id = ?',
        [student_id, schoolId]
      );
      if (!student) return res.status(404).json({ error: '学生不存在' });

      await adapter.run('UPDATE exam_attempt SET student_id = ? WHERE id = ?', [student_id, attemptId]);
      res.json({ success: true, attemptId, student });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createAttemptsRouter };
