/**
 * routes/sheets.js — 答题卡（sheets）复核、改分、采纳 AI 接口
 * 对应原型：阅卷复核（scr-grade）
 */
const express = require('express');
const { readAsDataUrl, removeImage } = require('../services/image-store');

function createSheetsRouter(adapter) {
  const router = express.Router();

  // ── 复核工作台：跨考试汇总可复核答题卡（顶部列表用） ───────────
  router.get('/review-list', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const rows = await adapter.all(
        `SELECT sh.id, sh.exam_id, sh.card_no, sh.status, sh.low_confidence,
                sh.student_id, sh.registration_conf, sh.created_at,
                e.name AS exam_name, e.subject, e.full_score,
                s.name AS student_name, s.student_no, s.class_name
         FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id
         LEFT JOIN students s ON s.id = sh.student_id
         WHERE e.school_id = ?
         ORDER BY sh.id DESC`,
        [schoolId]
      );
      res.json({ success: true, sheets: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 按考试列出答题卡（可筛选 pending / low / reviewed） ─────────
  router.get('/exam/:examId', async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const schoolId = req.schoolId;
      const filter = req.query.filter || 'pending';

      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [examId, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      let extraWhere = '';
      if (filter === 'pending') extraWhere = "AND sh.status IN ('uploaded','rectifying','segmenting','multimodal_scoring','pending_review')";
      else if (filter === 'low') extraWhere = "AND sh.low_confidence = 1";
      else if (filter === 'reviewed') extraWhere = "AND sh.status = 'reviewed'";

      const sheets = await adapter.all(
        `SELECT sh.*, s.student_no, s.name AS student_name
         FROM sheets sh
         LEFT JOIN students s ON s.id = sh.student_id
         WHERE sh.exam_id = ? ${extraWhere}
         ORDER BY sh.id`,
        [examId]
      );

      res.json({ success: true, sheets, filter });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 复核页数据（AI 分 + 教师分 + 批注 + 置信度） ───────────────
  router.get('/:sheetId/grading', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;

      const sheet = await adapter.one(
        `SELECT sh.*, e.name AS exam_name, e.full_score, s.name AS student_name, s.student_no
         FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id
         LEFT JOIN students s ON s.id = sh.student_id
         WHERE sh.id = ? AND e.school_id = ?`,
        [sheetId, schoolId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });

      // 该 sheet 的所有 score_items
      const items = await adapter.all(
        `SELECT si.*, q.part, q.q_no, q.q_type, q.per_score, q.answer AS correct_answer, q.rubric
         FROM score_items si
         LEFT JOIN questions q ON q.id = si.section_id
         WHERE si.sheet_id = ?
         ORDER BY q.order_no`,
        [sheetId]
      );

      // 批注
      const annotations = await adapter.all(
        `SELECT * FROM annotations WHERE sheet_id = ? ORDER BY id`,
        [sheetId]
      );

      res.json({
        success: true,
        sheet,
        score_items: items,
        annotations,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 修改分数（教师确认分） ────────────────────────────────────
  router.put('/:sheetId/scores', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;
      const { scores } = req.body; // [{ item_id, final_score }]

      if (!Array.isArray(scores)) {
        return res.status(400).json({ error: 'scores 必须是数组' });
      }

      const sheet = await adapter.one(
        `SELECT sh.*, e.school_id, e.status AS exam_status
         FROM sheets sh INNER JOIN exams e ON e.id = sh.exam_id
         WHERE sh.id = ?`,
        [sheetId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });
      if (sheet.school_id !== schoolId) return res.status(403).json({ error: '无权操作该答题卡' });
      if (sheet.exam_status === 'published') {
        return res.status(400).json({ error: '已发布的考卷分数不可修改' });
      }

      // 评分项必须属于这张答题卡，且分值不得越出单题满分
      const owned = await adapter.all(
        `SELECT si.id, q.per_score FROM score_items si
         LEFT JOIN questions q ON q.id = si.section_id
         WHERE si.sheet_id = ?`,
        [sheetId]
      );
      const perScore = new Map(owned.map(r => [r.id, r.per_score]));

      const payload = [];
      for (const sc of scores) {
        const itemId = Number(sc.item_id);
        if (!perScore.has(itemId)) {
          return res.status(403).json({ error: '评分项不属于该答题卡' });
        }
        const value = sc.final_score ?? 0;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          return res.status(400).json({ error: '分数必须是不小于 0 的数值' });
        }
        const cap = perScore.get(itemId);
        if (cap != null && value > cap) {
          return res.status(400).json({ error: '分数不得超过单题满分 ' + cap });
        }
        payload.push({ itemId, value });
      }

      await adapter.transaction(async (tx) => { const adapter = tx;
        for (const sc of payload) {
          await adapter.run(
            'UPDATE score_items SET final_score = ?, updated_by = ?, updated_at = ? WHERE id = ? AND sheet_id = ?',
            [sc.value, teacherId, new Date().toISOString(), sc.itemId, sheetId]
          );
        }

        // 重新计算 attempt 总分
        const total = await adapter.one(
          'SELECT COALESCE(SUM(final_score), 0) AS total FROM score_items WHERE sheet_id = ?',
          [sheetId]
        );
        if (sheet.attempt_id) {
          await adapter.run(
            'UPDATE exam_attempt SET total_score = ? WHERE id = ?',
            [total.total, sheet.attempt_id]
          );
        }

        await adapter.run(
          "UPDATE sheets SET status = 'reviewed' WHERE id = ?",
          [sheetId]
        );

        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [sheet.school_id, teacherId, 'score.update', 'sheet', sheetId,
           JSON.stringify({ updated_items: scores.length })]
        );
      });

      res.json({ success: true, sheetId, updated: scores.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 采纳 AI 评分（批量写 + 审计） ────────────────────────────
  router.post('/:sheetId/adopt-ai', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const sheet = await adapter.one(
        `SELECT sh.*, e.school_id, e.status AS exam_status FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id WHERE sh.id = ?`,
        [sheetId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });
      if (sheet.school_id !== schoolId) return res.status(403).json({ error: '无权操作该答题卡' });
      if (sheet.exam_status === 'published') {
        return res.status(400).json({ error: '已发布的考卷不可修改' });
      }

      const items = await adapter.all(
        'SELECT id, ai_score, ai_confidence FROM score_items WHERE sheet_id = ?',
        [sheetId]
      );

      let adopted = 0;
      await adapter.transaction(async (tx) => { const adapter = tx;
        for (const item of items) {
          if (item.ai_score != null) {
            await adapter.run(
              'UPDATE score_items SET final_score = ?, updated_by = ?, updated_at = ? WHERE id = ?',
              [item.ai_score, teacherId, new Date().toISOString(), item.id]
            );
            adopted++;
          }
        }
        const total = await adapter.one(
          'SELECT COALESCE(SUM(final_score), 0) AS total FROM score_items WHERE sheet_id = ?',
          [sheetId]
        );
        if (sheet.attempt_id) {
          await adapter.run('UPDATE exam_attempt SET total_score = ? WHERE id = ?', [total.total, sheet.attempt_id]);
        }
        await adapter.run("UPDATE sheets SET status = 'reviewed' WHERE id = ?", [sheetId]);
        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [sheet.school_id, teacherId, 'score.adopt_ai', 'sheet', sheetId,
           JSON.stringify({ adopted })]
        );
      });

      res.json({ success: true, sheetId, adopted, total: items.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 确认复核完成 ─────────────────────────────────────────────
  router.post('/:sheetId/review', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const sheet = await adapter.one(
        `SELECT sh.*, e.school_id, e.status AS exam_status FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id WHERE sh.id = ?`,
        [sheetId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });
      if (sheet.school_id !== schoolId) return res.status(403).json({ error: '无权操作该答题卡' });
      if (sheet.exam_status === 'published') {
        return res.status(400).json({ error: '已发布的考卷成绩为只读，不可再确认复核' });
      }

      const now = new Date().toISOString();
      await adapter.run("UPDATE sheets SET status = 'reviewed' WHERE id = ?", [sheetId]);
      if (sheet.attempt_id) {
        await adapter.run(
          "UPDATE exam_attempt SET status = 'reviewed', reviewed_at = ? WHERE id = ?",
          [now, sheet.attempt_id]
        );
      }
      await adapter.run(
        `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [sheet.school_id, teacherId, 'sheet.reviewed', 'sheet', sheetId, JSON.stringify({ status: 'reviewed' })]
      );

      res.json({ success: true, sheetId, status: 'reviewed' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 复核详情聚合：原图 + 切图 + 识别内容 + 评分 + 学生信息 ────
  router.get('/:sheetId/review', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;

      const sheet = await adapter.one(
        `SELECT sh.*, e.name AS exam_name, e.full_score, e.subject,
                s.name AS student_name, s.student_no, s.class_name
         FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id
         LEFT JOIN students s ON s.id = sh.student_id
         WHERE sh.id = ? AND e.school_id = ?`,
        [sheetId, schoolId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });

      // 原图 + 尺寸（从 base64 头推算：JPEG/PNG 需解析，这里返回 dataURL，前端 img 可读自然尺寸）
      const originalImage = readAsDataUrl(sheet.original_key);

      // 模板 regions（归一化坐标），用于前端在整图上定位切片
      let regions = [];
      if (sheet.template_id) {
        const tpl = await adapter.one('SELECT regions FROM templates WHERE id = ?', [sheet.template_id]);
        if (tpl && tpl.regions) {
          try { regions = JSON.parse(tpl.regions); } catch (e) { regions = []; }
        }
      }

      // 切图（按 id 排序 = 切割顺序）
      const cropRows = await adapter.all(
        'SELECT * FROM crops WHERE sheet_id = ? ORDER BY id',
        [sheetId]
      );
      const crops = cropRows.map(c => {
        let box = {};
        try { box = JSON.parse(c.box || '{}'); } catch (e) { box = {}; }
        return {
          id: c.id,
          part: box.part != null ? box.part : '',
          qno: box.qno != null ? box.qno : '',
          type: box.type || 'subjective',
          channel: box.channel || 'multimodal',
          rect: box.rect || null,
          mergedFrom: box.mergedFrom || [],
          section_id: c.section_id,
          image: readAsDataUrl(c.image_key),
        };
      });

      // 识别记录：解析 raw，key = crop_id（学生信息为独立 kind）
      const recogRows = await adapter.all(
        `SELECT r.* FROM recognitions r
         INNER JOIN crops c ON c.id = r.crop_id
         WHERE c.sheet_id = ? ORDER BY r.id`,
        [sheetId]
      );
      const recognitions = {};
      let studentInfo = null;
      for (const r of recogRows) {
        let data = {};
        try { data = JSON.parse(r.raw || '{}'); } catch (e) { data = {}; }
        const entry = {
          channel: r.channel,
          confidence: r.confidence,
          engine: r.engine_version,
          ...data,
        };
        if (data.kind === 'student_info') {
          studentInfo = { ...entry };
        } else {
          (recognitions[r.crop_id] = recognitions[r.crop_id] || []).push(entry);
        }
      }
      crops.forEach(c => { c.recognition = recognitions[c.id] || []; });

      // 评分项：按 section_id 归集
      const scoreRows = await adapter.all(
        `SELECT si.*, q.part, q.q_no, q.q_type, q.answer AS correct_answer,
                q.per_score, q.rubric, q.stem, q.channel AS q_channel
         FROM score_items si
         LEFT JOIN questions q ON q.id = si.section_id
         WHERE si.sheet_id = ? ORDER BY q.order_no, si.id`,
        [sheetId]
      );
      const scoreItems = scoreRows.map(s => ({
        id: s.id,
        section_id: s.section_id,
        part: s.part || '',
        q_no: s.q_no || '',
        q_type: s.q_type || '',
        stem: s.stem || '',
        rubric: s.rubric || '',
        correct_answer: s.correct_answer,
        per_score: s.per_score,
        channel: s.q_channel || '',
        ai_score: s.ai_score,
        ai_confidence: s.ai_confidence,
        final_score: s.final_score,
      }));

      // 学生信息兜底：DB 中已绑定学生时补齐
      if (sheet.student_no || sheet.student_name) {
        studentInfo = studentInfo || {};
        studentInfo.student_no = studentInfo.student_no || sheet.student_no || '';
        studentInfo.name = studentInfo.name || sheet.student_name || '';
        studentInfo.class_name = studentInfo.class_name || sheet.class_name || '';
        studentInfo.bound = studentInfo.bound || !!sheet.student_id;
      }

      // attempt 总分
      let totalScore = null;
      if (sheet.attempt_id) {
        const att = await adapter.one('SELECT total_score, status FROM exam_attempt WHERE id = ?', [sheet.attempt_id]);
        if (att) totalScore = att.total_score;
      }

      res.json({
        success: true,
        sheet: {
          id: sheet.id,
          exam_id: sheet.exam_id,
          exam_name: sheet.exam_name,
          subject: sheet.subject,
          status: sheet.status,
          card_no: sheet.card_no,
          student_id: sheet.student_id,
          student_name: sheet.student_name,
          student_no: sheet.student_no,
          class_name: sheet.class_name,
          registration_conf: sheet.registration_conf,
          full_score: sheet.full_score,
          created_at: sheet.created_at,
        },
        originalImage,
        regions,
        crops,
        studentInfo,
        scoreItems,
        totalScore,
      });
    } catch (err) {
      console.error('[sheets] review error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── 人工修正学生信息：upsert 名单 + 绑定答题卡与答卷 + 回写识别记录 ──
  router.put('/:sheetId/student', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;
      const no = String(req.body.student_no || '').trim();
      const name = String(req.body.name || '').trim();
      const cls = String(req.body.class_name || '').trim();
      const dept = String(req.body.school || '').trim();
      if (!no) return res.status(400).json({ error: '学号不能为空' });

      const sheet = await adapter.one(
        `SELECT sh.id, sh.exam_id, sh.attempt_id, e.school_id
         FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id
         WHERE sh.id = ? AND e.school_id = ?`,
        [sheetId, schoolId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });

      let stu = await adapter.one(
        'SELECT * FROM students WHERE school_id = ? AND student_no = ?',
        [schoolId, no]
      );
      if (stu) {
        await adapter.run('UPDATE students SET name = ?, class_name = ? WHERE id = ?', [
          name || stu.name,
          cls || stu.class_name,
          stu.id,
        ]);
      } else {
        const r = await adapter.run(
          'INSERT INTO students (school_id, student_no, name, class_name) VALUES (?, ?, ?, ?)',
          [schoolId, no, name || no, cls || null]
        );
        stu = { id: r.lastId };
      }

      await adapter.run('UPDATE sheets SET student_id = ? WHERE id = ?', [stu.id, sheetId]);
      if (sheet.attempt_id) {
        await adapter.run('UPDATE exam_attempt SET student_id = ? WHERE id = ?', [stu.id, sheet.attempt_id]);
      }
      await adapter.run('INSERT OR IGNORE INTO exam_students (exam_id, student_id) VALUES (?, ?)', [
        sheet.exam_id,
        stu.id,
      ]);

      // 回写最近一条 student_info 识别记录，保证重进复核与首读冻结沿用教师修正值
      const recRows = await adapter.all(
        `SELECT r.id, r.raw FROM recognitions r
         INNER JOIN crops c ON c.id = r.crop_id
         WHERE c.sheet_id = ? ORDER BY r.id`,
        [sheetId]
      );
      let target = null;
      for (const x of recRows) {
        try {
          const d = JSON.parse(x.raw || '{}');
          if (d.kind === 'student_info') target = { id: x.id, data: d };
        } catch (e) { /* 非 JSON 忽略 */ }
      }
      if (target) {
        Object.assign(target.data, {
          student_no: no,
          name: name || target.data.name,
          school: dept || target.data.school,
          class_name: cls || target.data.class_name,
          bound: true,
          manual: true,
        });
        await adapter.run('UPDATE recognitions SET raw = ? WHERE id = ?', [JSON.stringify(target.data), target.id]);
      } else {
        const stuCrop = await adapter.one(
          `SELECT id FROM crops WHERE sheet_id = ? AND box LIKE '%"type":"student"%' ORDER BY id DESC LIMIT 1`,
          [sheetId]
        );
        if (stuCrop) {
          const raw = JSON.stringify({
            kind: 'student_info',
            student_no: no,
            name: name || no,
            school: dept,
            class_name: cls,
            bound: true,
            manual: true,
          });
          await adapter.run(
            `INSERT INTO recognitions (crop_id, channel, raw, confidence, engine_version) VALUES (?, 'multimodal', ?, 1, '人工修正')`,
            [stuCrop.id, raw]
          );
        }
      }

      res.json({ success: true, student: { id: stu.id, student_no: no, name, class_name: cls } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 删除答题卡：级联删库记录（crops/score_items/annotations 随外键级联）并清理落盘图片 ──
  router.delete('/:sheetId', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;

      const sheet = await adapter.one(
        `SELECT sh.id, sh.attempt_id, sh.original_key, sh.rectified_key,
                sh.full_key, sh.raw_key, sh.crop_key
         FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id
         WHERE sh.id = ? AND e.school_id = ?`,
        [sheetId, schoolId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });

      const cropRows = await adapter.all('SELECT image_key FROM crops WHERE sheet_id = ?', [sheetId]);

      await adapter.run('DELETE FROM sheets WHERE id = ?', [sheetId]);

      // 一卡一人建答卷：该答卷不再有任何卡时一并删除，避免成绩列表残留空行
      if (sheet.attempt_id) {
        const remain = await adapter.one(
          'SELECT COUNT(*) AS c FROM sheets WHERE attempt_id = ?',
          [sheet.attempt_id]
        );
        if (remain && Number(remain.c) === 0) {
          await adapter.run('DELETE FROM exam_attempt WHERE id = ?', [sheet.attempt_id]);
        }
      }

      [sheet.original_key, sheet.rectified_key, sheet.full_key, sheet.raw_key, sheet.crop_key]
        .concat(cropRows.map((c) => c.image_key))
        .forEach(removeImage);

      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createSheetsRouter };
