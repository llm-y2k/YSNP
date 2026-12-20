/**
 * routes/exams.js — 考卷（阅卷工作）CRUD 与草稿向导接口
 */
const express = require('express');

function createExamsRouter(adapter) {
  const router = express.Router();

  // ── 辅助：校验考卷归属学校 ────────────────────────────────────────
  // 同校教师共享阅卷工作，跨校一律拒绝（不能只按 examId 定位就放行）
  async function assertExamAccess(examId, schoolId) {
    const exam = await adapter.one('SELECT * FROM exams WHERE id = ?', [examId]);
    if (!exam) throw { code: 404, message: '考卷不存在' };
    if (Number(exam.school_id) !== Number(schoolId)) {
      throw { code: 403, message: '无权访问该考卷' };
    }
    return exam;
  }

  // ── 草稿列表（继续上次编辑） ─────────────────────────────────────
  router.get('/drafts', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const rows = await adapter.all(
        `SELECT e.id, e.name, e.subject, e.grade_class, e.full_score,
                e.status, e.exam_date, e.updated_at, e.created_by,
                c.name AS created_by_name,
                (SELECT COUNT(*) FROM questions q WHERE q.exam_id = e.id) AS question_count
         FROM exams e LEFT JOIN teachers c ON c.id = e.created_by
         WHERE e.school_id = ? AND e.status = 'draft'
         ORDER BY e.updated_at DESC`,
        [schoolId]
      );
      res.json({ success: true, drafts: rows });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 创建草稿（向导步骤 1 进入时调用一次） ────────────────────────
  router.post('/drafts', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const { name, subject, grade_class, full_score, exam_date, ai_enabled } = req.body;

      if (!name || !name.trim()) {
        return res.status(400).json({ error: '请填写工作名称' });
      }

      const result = await adapter.run(
        `INSERT INTO exams (school_id, name, subject, grade_class, full_score, exam_date,
                            status, ai_enabled, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        [
          schoolId,
          name.trim(),
          subject || null,
          grade_class || null,
          full_score || 100,
          exam_date || null,
          ai_enabled ? 1 : 0,
          teacherId,
        ]
      );
      const exam = await adapter.one('SELECT * FROM exams WHERE id = ?', [result.lastId]);
      res.status(201).json({ success: true, exam });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 读取完整草稿（含 questions、名单） ───────────────────────────
  router.get('/:id/draft', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);

      if (exam.status === 'published') {
        return res.status(400).json({ error: '该阅卷工作已发布，成绩只读不可再编辑' });
      }

      const questions = await adapter.all(
        'SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no',
        [examId]
      );

      const roster = await adapter.all(
        `SELECT s.id, s.student_no, s.name, s.class_name, es.seat_no
         FROM students s
         INNER JOIN exam_students es ON es.student_id = s.id
         WHERE es.exam_id = ?
         ORDER BY es.seat_no, s.student_no`,
        [examId]
      );

      const sheetCount = await adapter.one(
        "SELECT COUNT(*) as c FROM sheets WHERE exam_id = ? AND status = 'awaiting_upload'",
        [examId]
      );

      res.json({
        success: true,
        exam,
        questions,
        roster,
        awaitingUploadCount: sheetCount.c || 0,
        rosterMode: roster.length > 0 ? 'imported' : 'none',
      });
    } catch (err) {
      const status = err.code === 403 || err.code === 404 ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 服务端重算汇总（确认创建页） ──────────────────────────────────
  router.get('/:id/draft/summary', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);

      const questions = await adapter.all(
        'SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no',
        [examId]
      );

      const totalScore = questions.reduce((sum, q) => sum + (q.per_score || 0), 0);
      const perPart = {};
      for (const q of questions) {
        if (!perPart[q.part]) perPart[q.part] = { total: 0, count: 0, omr: 0, multimodal: 0 };
        perPart[q.part].total += q.per_score || 0;
        perPart[q.part].count += 1;
        if (q.channel === 'omr') perPart[q.part].omr += 1;
        else perPart[q.part].multimodal += 1;
      }

      const rosterCount = await adapter.one(
        'SELECT COUNT(*) as c FROM exam_students WHERE exam_id = ?',
        [examId]
      );

      const scoreConsistent = Math.abs(totalScore - exam.full_score) < 0.01;

      res.json({
        success: true,
        summary: {
          examId: exam.id,
          name: exam.name,
          subject: exam.subject,
          grade_class: exam.grade_class,
          full_score: exam.full_score,
          total_computed: totalScore,
          score_consistent: scoreConsistent,
          question_count: questions.length,
          per_part: perPart,
          roster_mode: rosterCount.c > 0 ? 'imported' : 'none',
          roster_count: rosterCount.c,
          ai_enabled: exam.ai_enabled,
          status: exam.status,
        },
      });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 步骤 1：基本信息 PATCH ────────────────────────────────────────
  router.patch('/:id/draft/basic', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);
      if (exam.status === 'published') {
        return res.status(400).json({ error: '该考试已发布，基本信息不可修改' });
      }

      const { name, subject, grade_class, full_score, exam_date, ai_enabled } = req.body;

      // 更新基本字段
      const updates = [];
      const params = [];

      if (name !== undefined) {
        if (!name.trim()) return res.status(400).json({ error: '名称不能为空' });
        updates.push('name = ?');
        params.push(name.trim());
      }
      if (subject !== undefined) { updates.push('subject = ?'); params.push(subject || null); }
      if (grade_class !== undefined) { updates.push('grade_class = ?'); params.push(grade_class || null); }
      if (full_score !== undefined) { updates.push('full_score = ?'); params.push(full_score); }
      if (exam_date !== undefined) { updates.push('exam_date = ?'); params.push(exam_date || null); }
      if (ai_enabled !== undefined) { updates.push('ai_enabled = ?'); params.push(ai_enabled ? 1 : 0); }

      if (updates.length === 0) {
        return res.json({ success: true, exam });
      }

      updates.push(`updated_at = '${new Date().toISOString()}'`);
      params.push(examId);
      await adapter.run(`UPDATE exams SET ${updates.join(', ')} WHERE id = ?`, params);

      const updated = await adapter.one('SELECT * FROM exams WHERE id = ?', [examId]);
      res.json({ success: true, exam: updated });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 步骤 2：整表覆盖保存题目（一行一题，7 列） ────────────────────
  router.put('/:id/draft/questions', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);
      if (exam.status === 'published') {
        return res.status(400).json({ error: '该考试已发布，题目不可修改' });
      }

      // 支持 updated_at 乐观锁
      if (req.body.updated_at) {
        const current = await adapter.one('SELECT updated_at FROM exams WHERE id = ?', [examId]);
        if (current && current.updated_at !== req.body.updated_at) {
          return res.status(409).json({
            error: '草稿已被其他操作修改，请刷新后重试',
            current_updated_at: current.updated_at,
          });
        }
      }

      const rows = req.body.questions;
      if (!Array.isArray(rows)) {
        return res.status(400).json({ error: 'questions 必须是数组' });
      }

      // 校验并归一化每一行
      const normalized = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const part = String(r.part ?? '').trim();
        const qNo = String(r.q_no ?? r.q_no ?? '').trim();
        const qTypeRaw = String(r.q_type ?? '').trim().toLowerCase();
        const perScoreNum = parseFloat(String(r.per_score ?? ''));

        if (!part) throw { code: 400, message: `第 ${i + 1} 行：Part 不能为空` };
        if (!qNo) throw { code: 400, message: `第 ${i + 1} 行：题号不能为空` };
        if (!['choice', 'subjective'].includes(qTypeRaw)) {
          throw { code: 400, message: `第 ${i + 1} 行：题型必须是 选择题/主观题` };
        }
        if (isNaN(perScoreNum) || perScoreNum <= 0) {
          throw { code: 400, message: `第 ${i + 1} 行：单题分必须是大于 0 的数字` };
        }

        const channel = qTypeRaw === 'choice' ? 'omr' : 'multimodal';
        normalized.push({
          part,
          q_no: qNo,
          q_type: qTypeRaw,
          answer: String(r.answer ?? '').trim() || null,
          per_score: perScoreNum,
          stem: String(r.stem ?? '').trim() || null,
          rubric: String(r.rubric ?? '').trim() || null,
          channel,
        });
      }

      // 分值守恒校验
      const totalScore = normalized.reduce((s, q) => s + q.per_score, 0);
      if (Math.abs(totalScore - exam.full_score) >= 0.01) {
        return res.status(400).json({
          error: `分值守恒失败：题目总分 ${totalScore} ≠ 满分 ${exam.full_score}`,
          total: totalScore,
          expected: exam.full_score,
        });
      }

      // 保存题目：草稿直接先删后插；已激活考卷保留题目主键同步修改，
      // 避免 crops/score_items 中的 section_id 引用悬空
      const nowIso = new Date().toISOString();
      if (exam.status === 'draft') {
        await adapter.transaction(async (tx) => { const adapter = tx;
          await adapter.run('DELETE FROM questions WHERE exam_id = ?', [examId]);
          for (let i = 0; i < normalized.length; i++) {
            const q = normalized[i];
            await adapter.run(
              `INSERT INTO questions (exam_id, order_no, part, q_no, q_type, answer, per_score, stem, rubric, channel)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [examId, i + 1, q.part, q.q_no, q.q_type, q.answer, q.per_score, q.stem, q.rubric, q.channel]
            );
          }
          await adapter.run(`UPDATE exams SET updated_at = ? WHERE id = ?`, [nowIso, examId]);
        });
      } else {
        const oldQs = await adapter.all(
          'SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no', [examId]
        );
        const keyOf = (part, qNo) => String(part) + '\u0000' + String(qNo);
        const pools = new Map();
        oldQs.forEach((o) => {
          const k = keyOf(o.part, o.q_no);
          if (!pools.has(k)) pools.set(k, []);
          pools.get(k).push(o);
        });

        const kept = new Set();
        const plan = [];
        for (let i = 0; i < normalized.length; i++) {
          const q = normalized[i];
          const bucket = pools.get(keyOf(q.part, q.q_no)) || [];
          const hit = bucket.find((o) => !kept.has(o.id));
          if (hit) {
            kept.add(hit.id);
            plan.push({ mode: 'update', q, id: hit.id, orderNo: i + 1 });
          } else {
            plan.push({ mode: 'insert', q, orderNo: i + 1 });
          }
        }

        const removed = oldQs.filter((o) => !kept.has(o.id));
        const blocked = [];
        for (const o of removed) {
          const ref = await adapter.one(
            `SELECT (SELECT COUNT(*) FROM crops WHERE section_id = ?)
                 + (SELECT COUNT(*) FROM score_items WHERE section_id = ?) AS c`,
            [o.id, o.id]
          );
          if (ref && Number(ref.c) > 0) blocked.push(`${o.part} ${o.q_no}`);
        }
        if (blocked.length) {
          return res.status(400).json({
            error: '无法删除题目：' + blocked.join('、') + '。已有答题卡切图或判分结果引用这些题目，请保留对应行后再保存。',
          });
        }

        await adapter.transaction(async (tx) => { const adapter = tx;
          for (const p of plan) {
            if (p.mode === 'update') {
              await adapter.run(
                `UPDATE questions SET order_no = ?, part = ?, q_no = ?, q_type = ?, answer = ?,
                                        per_score = ?, stem = ?, rubric = ?, channel = ?, updated_at = ?
                 WHERE id = ?`,
                [p.orderNo, p.q.part, p.q.q_no, p.q.q_type, p.q.answer,
                 p.q.per_score, p.q.stem, p.q.rubric, p.q.channel, nowIso, p.id]
              );
            } else {
              await adapter.run(
                `INSERT INTO questions (exam_id, order_no, part, q_no, q_type, answer, per_score, stem, rubric, channel)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [examId, p.orderNo, p.q.part, p.q.q_no, p.q.q_type, p.q.answer,
                 p.q.per_score, p.q.stem, p.q.rubric, p.q.channel]
              );
            }
          }
          for (const o of removed) {
            await adapter.run('DELETE FROM questions WHERE id = ?', [o.id]);
          }
          await adapter.run(`UPDATE exams SET updated_at = ? WHERE id = ?`, [nowIso, examId]);
        });
      }

      const updated = await adapter.one('SELECT * FROM exams WHERE id = ?', [examId]);
      res.json({ success: true, exam: updated, count: normalized.length });
    } catch (err) {
      const status = err.code === 400 ? 400 : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 下载导入模板（7 列 TSV） ─────────────────────────────────────
  router.get('/:id/draft/questions/template', async (req, res) => {
    try {
      const headers = [
        'Part',
        '题号',
        '题型',
        '答案',
        '单题分',
        '题干(可选填写)',
        '评分要点(可选填写)',
      ];
      const exampleRows = [
        ['Part 1', '1', '主观题', '', '15', '写一篇关于"科技改变生活"的英语短文', '内容切题、结构完整、语法准确、词汇丰富'],
        ['Part 2', '1', '选择题', 'A', '1', 'What does the man mean?', ''],
        ['Part 2', '2', '选择题', 'B', '1', 'Where is the lecture usually held?', ''],
        ['Part 3', '26', '主观题', '', '2', '根据文章判断正误', ''],
        ['Part 4', '56', '主观题', '', '15', '将中文翻译成英文', '核心信息点各 1 分，表达流畅加 1 分'],
      ];

      const tsv = [headers, ...exampleRows]
        .map((row) => row.map((v) => String(v ?? '').replace(/\t/g, ' ').replace(/\n/g, ' '))
        .join('\t'))
        .join('\n');

      // BOM + TSV
      const bom = '\uFEFF';
      res.setHeader('Content-Type', 'text/tab-separated-values; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="ysnp_question_template.tsv"');
      res.send(bom + tsv);
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 步骤 2：名单导入（替换语义，可选） ────────────────────────────
  router.post('/:id/draft/roster', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);
      if (exam.status === 'published') {
        return res.status(400).json({ error: '该考试已发布，名单不可修改' });
      }

      const rows = req.body.students; // [{ student_no, name, class_name }]
      if (!Array.isArray(rows)) {
        return res.status(400).json({ error: 'students 必须是数组' });
      }

      const errors = [];
      const seen = new Set();
      const prepared = [];

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const no = String(r.student_no ?? '').trim();
        const name = String(r.name ?? '').trim();
        if (!no) { errors.push({ row: i + 1, error: '学号不能为空' }); continue; }
        if (seen.has(no)) { errors.push({ row: i + 1, error: `学号 ${no} 重复` }); continue; }
        seen.add(no);
        prepared.push({ student_no: no, name: name || no, class_name: r.class_name || null });
      }

      if (errors.length > 0) {
        return res.status(400).json({ error: '名单解析失败', details: errors.slice(0, 20) });
      }

      if (exam.status !== 'draft') {
        // 已激活考卷：只同步名单成员，不生成占位答题卡、不清空已采集数据
        const preparedIds = [];
        await adapter.transaction(async (tx) => { const adapter = tx;
          for (const s of prepared) {
            const existing = await adapter.one(
              'SELECT id FROM students WHERE school_id = ? AND student_no = ?',
              [schoolId, s.student_no]
            );
            let studentId;
            if (existing) {
              studentId = existing.id;
            } else {
              const r = await adapter.run(
                'INSERT INTO students (school_id, student_no, name, class_name) VALUES (?, ?, ?, ?)',
                [schoolId, s.student_no, s.name, s.class_name]
              );
              studentId = r.lastId;
            }
            preparedIds.push(studentId);
          }

          const current = await adapter.all(
            'SELECT student_id FROM exam_students WHERE exam_id = ?', [examId]
          );
          const currentIds = current.map((r) => Number(r.student_id));
          const keep = new Set(preparedIds.map(Number));

          for (const sid of preparedIds) {
            if (!currentIds.includes(Number(sid))) {
              await adapter.run(
                'INSERT INTO exam_students (exam_id, student_id) VALUES (?, ?)',
                [examId, sid],
                { skipReturning: true }
              );
            }
          }

          const removed = currentIds.filter((sid) => !keep.has(Number(sid)));
          for (const sid of removed) {
            const bound = await adapter.one(
              'SELECT COUNT(*) AS c FROM sheets WHERE exam_id = ? AND student_id = ?',
              [examId, sid]
            );
            if (bound && Number(bound.c) > 0) {
              throw { code: 400, message: '无法从名单移除：该学生已有采集的答题卡，请先处理其答卷' };
            }
            await adapter.run(
              'DELETE FROM exam_students WHERE exam_id = ? AND student_id = ?',
              [examId, sid]
            );
          }
        });

        return res.json({ success: true, count: prepared.length });
      }

      await adapter.transaction(async (tx) => { const adapter = tx;
        // 替换语义：先清空
        await adapter.run('DELETE FROM exam_students WHERE exam_id = ?', [examId]);
        await adapter.run(
          "DELETE FROM sheets WHERE exam_id = ? AND status = 'awaiting_upload'",
          [examId]
        );

        for (const s of prepared) {
          // upsert student
          const existing = await adapter.one(
            'SELECT id FROM students WHERE school_id = ? AND student_no = ?',
            [schoolId, s.student_no]
          );
          let studentId;
          if (existing) {
            studentId = existing.id;
          } else {
            const r = await adapter.run(
              'INSERT INTO students (school_id, student_no, name, class_name) VALUES (?, ?, ?, ?)',
              [schoolId, s.student_no, s.name, s.class_name]
            );
            studentId = r.lastId;
          }

          await adapter.run(
            'INSERT INTO exam_students (exam_id, student_id) VALUES (?, ?)',
            [examId, studentId],
            { skipReturning: true }
          );

          // 预生成 awaiting_upload 占位行
          await adapter.run(
            "INSERT INTO sheets (exam_id, student_id, status) VALUES (?, ?, 'awaiting_upload')",
            [examId, studentId]
          );
        }
      });

      res.json({ success: true, count: prepared.length });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 清空名单（回到未录入状态） ──────────────────────────────────
  router.delete('/:id/draft/roster', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);
      if (exam.status !== 'draft') {
        return res.status(400).json({ error: '考卷已激活，名单不可修改' });
      }

      await adapter.transaction(async (tx) => { const adapter = tx;
        await adapter.run('DELETE FROM exam_students WHERE exam_id = ?', [examId]);
        await adapter.run(
          "DELETE FROM sheets WHERE exam_id = ? AND status = 'awaiting_upload'",
          [examId]
        );
      });

      res.json({ success: true, message: '名单已清空' });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 校验草稿（返回 { errors, warnings }） ───────────────────────
  router.post('/:id/draft/validate', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);

      const errors = [];
      const warnings = [];

      if (!exam.name) errors.push({ field: 'name', error: '名称不能为空' });
      if (!exam.full_score || exam.full_score <= 0) errors.push({ field: 'full_score', error: '满分必须大于 0' });

      const questions = await adapter.all(
        'SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no',
        [examId]
      );
      const totalScore = questions.reduce((s, q) => s + (q.per_score || 0), 0);
      if (Math.abs(totalScore - exam.full_score) >= 0.01) {
        errors.push({ field: 'questions', error: `题目总分 ${totalScore} ≠ 满分 ${exam.full_score}` });
      }

      const rosterCount = await adapter.one('SELECT COUNT(*) as c FROM exam_students WHERE exam_id = ?', [examId]);
      if (rosterCount.c === 0) {
        warnings.push({ field: 'roster', warning: '未录入名单，统计按实际采集份数计算，发布前需绑定学生' });
      }

      res.json({ success: true, errors, warnings, can_activate: errors.length === 0 });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 激活：draft → collecting（原子事务） ────────────────────────
  router.post('/:id/activate', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;

      const exam = await assertExamAccess(examId, schoolId);
      if (exam.status !== 'draft') {
        return res.status(400).json({ error: '只有草稿状态的考卷可以激活' });
      }

      // ── 全量重算校验 ──────────────────────────────────────────
      const questions = await adapter.all('SELECT * FROM questions WHERE exam_id = ?', [examId]);
      const totalScore = questions.reduce((s, q) => s + (q.per_score || 0), 0);
      if (questions.length === 0) {
        return res.status(400).json({ error: '激活失败：未录入任何题目，请先完成第 2 步' });
      }
      if (Math.abs(totalScore - exam.full_score) >= 0.01) {
        return res.status(400).json({
          error: `激活失败：题目总分 ${totalScore} ≠ 满分 ${exam.full_score}，请检查第 2 步`,
        });
      }

      const rosterCount = await adapter.one('SELECT COUNT(*) as c FROM exam_students WHERE exam_id = ?', [examId]);
      const sheetCount = await adapter.one('SELECT COUNT(*) as c FROM sheets WHERE exam_id = ?', [examId]);

      await adapter.transaction(async (tx) => { const adapter = tx;
        const now = new Date().toISOString();
        await adapter.run(
          `UPDATE exams SET status = 'collecting', activated_at = ?, updated_at = ? WHERE id = ?`,
          [now, now, examId]
        );
        // 写审计日志
        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [schoolId, teacherId, 'exam.activate', 'exam', examId, JSON.stringify({ status: 'collecting' })]
        );
      });

      res.json({
        success: true,
        examId,
        status: 'collecting',
        sheetCount: sheetCount.c,
        questionCount: questions.length,
        rosterMode: rosterCount.c > 0 ? 'imported' : 'none',
      });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 考卷列表（工作台） ───────────────────────────────────────────
  router.get('/', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const rows = await adapter.all(
        `SELECT e.*, c.name AS created_by_name,
                (SELECT COUNT(*) FROM questions q WHERE q.exam_id = e.id) AS question_count,
                (SELECT COUNT(*) FROM exam_students es WHERE es.exam_id = e.id) AS student_count
         FROM exams e LEFT JOIN teachers c ON c.id = e.created_by
         WHERE e.school_id = ?
         ORDER BY e.updated_at DESC`,
        [schoolId]
      );
      res.json({ success: true, exams: rows });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 读取单个考卷详情 ────────────────────────────────────────────
  router.get('/:id', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);
      const questions = await adapter.all('SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no', [examId]);
      res.json({ success: true, exam, questions });
    } catch (err) {
      const status = [400,403,404].includes(err.code) ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  // ── 删除阅卷工作 ────────────────────────────────────────────────
  router.delete('/:id', async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const teacherId = req.teacherId;
      const schoolId = req.schoolId;
      const exam = await assertExamAccess(examId, schoolId);
      if (exam.status === 'published') {
        return res.status(409).json({ error: '成绩已发布，阅卷工作不可删除' });
      }

      await adapter.transaction(async (tx) => { const adapter = tx;
        await adapter.run('DELETE FROM questions WHERE exam_id = ?', [examId]);
        await adapter.run('DELETE FROM exam_students WHERE exam_id = ?', [examId]);
        await adapter.run('DELETE FROM sheets WHERE exam_id = ?', [examId]);
        await adapter.run('DELETE FROM exams WHERE id = ?', [examId]);
        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, before)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [exam.school_id, teacherId, 'exam.delete', 'exam', examId,
           JSON.stringify({ name: exam.name, status: exam.status })]
        );
      });

      res.json({ success: true, message: '阅卷工作已删除' });
    } catch (err) {
      const status = err.code === 403 || err.code === 404 ? err.code : 500;
      res.status(status).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createExamsRouter };
