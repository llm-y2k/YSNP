/**
 * routes/scans.js — 答题卡扫描与采集会话接口
 * 对应原型：扫描答题卡页面（scr-scan）
 */
const express = require('express');
const { saveImage, readAsDataUrl, removeImage, safeResolve } = require('../services/image-store');
const aiVision = require('../services/ai-vision');

function createScansRouter(adapter) {
  const router = express.Router();

  // ── 创建扫描会话（选择考试项目、卡模板与卡序） ────────────────────
  router.post('/sessions', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;
      const { exam_id, card_order } = req.body;

      if (!exam_id) {
        return res.status(400).json({ error: '必须指定 exam_id' });
      }

      const exam = await adapter.one('SELECT * FROM exams WHERE id = ? AND school_id = ?', [exam_id, schoolId]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      const orderJson = JSON.stringify(card_order || [{ card_no: 1, name: '主客观答题卡', template_id: null }]);

      const result = await adapter.run(
        `INSERT INTO scan_sessions (exam_id, school_id, created_by, card_order, status)
         VALUES (?, ?, ?, ?, 'active')`,
        [exam_id, schoolId, teacherId, orderJson]
      );

      const session = await adapter.one('SELECT * FROM scan_sessions WHERE id = ?', [result.lastId]);
      res.status(201).json({ success: true, session });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 获取扫描会话详情 ───────────────────────────────────────────
  router.get('/sessions/:id', async (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const schoolId = req.schoolId;
      const session = await adapter.one(
        'SELECT * FROM scan_sessions WHERE id = ? AND school_id = ?',
        [sessionId, schoolId]
      );
      if (!session) return res.status(404).json({ error: '扫描会话不存在' });

      const sheets = await adapter.all(
        'SELECT * FROM sheets WHERE exam_id = ? ORDER BY id DESC',
        [session.exam_id]
      );

      res.json({
        success: true,
        session: {
          ...session,
          card_order: session.card_order ? JSON.parse(session.card_order) : [],
        },
        sheets,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 批量上传/追加答题卡页（模拟高拍仪或文件上传） ───────────────
  router.post('/sessions/:id/pages', async (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const schoolId = req.schoolId;
      const session = await adapter.one(
        'SELECT * FROM scan_sessions WHERE id = ? AND school_id = ?',
        [sessionId, schoolId]
      );
      if (!session) return res.status(404).json({ error: '扫描会话不存在' });

      const { files } = req.body; // [{ original_key, card_no, student_no }]
      if (!Array.isArray(files) || files.length === 0) {
        return res.status(400).json({ error: 'files 不能为空' });
      }

      const createdSheets = [];

      await adapter.transaction(async (tx) => { const adapter = tx;
        for (const f of files) {
          let studentId = null;
          if (f.student_no) {
            const st = await adapter.one(
              'SELECT id FROM students WHERE school_id = ? AND student_no = ?',
              [schoolId, f.student_no]
            );
            if (st) studentId = st.id;
          }

          // 校验 original_key 防路径遍历
          const rawKey = f.original_key || 'sheet_scan_' + Date.now() + '.png';
          if (!safeResolve(rawKey)) {
            throw new Error('非法的文件路径: ' + rawKey);
          }

          const resSheet = await adapter.run(
            `INSERT INTO sheets (exam_id, card_no, student_id, original_key, status)
             VALUES (?, ?, ?, ?, 'uploaded')`,
            [session.exam_id, f.card_no || 1, studentId, rawKey]
          );

          const sheet = await adapter.one('SELECT * FROM sheets WHERE id = ?', [resSheet.lastId]);
          createdSheets.push(sheet);
        }
      });

      res.json({ success: true, count: createdSheets.length, sheets: createdSheets });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 保存一张已切割的答题卡（原图 + 按 part+qno 合并后的切图） ────
  // body: { student_no?, template_id?, original_image?, crops:[{part,qno,type,channel,box,image}] }
  router.post('/sessions/:id/sheets', async (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;
      const session = await adapter.one(
        'SELECT * FROM scan_sessions WHERE id = ? AND school_id = ?',
        [sessionId, schoolId]
      );
      if (!session) return res.status(404).json({ error: '扫描会话不存在' });

      const examId = session.exam_id;
      const { student_no, template_id, card_no, original_image, crop_image } = req.body;
      let crops = Array.isArray(req.body.crops) ? req.body.crops : [];

      // 题库：用于把 crop 的 part+qno 绑定到具体题目
      const questions = await adapter.all('SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no', [examId]);

      // 学生
      let studentId = null;
      if (student_no) {
        const st = await adapter.one(
          'SELECT id FROM students WHERE school_id = ? AND student_no = ?',
          [schoolId, String(student_no).trim()]
        );
        if (st) studentId = st.id;
      }

      // 每张卡对应一份答卷（批量扫描模式：一卡一人）
      const attemptNoRow = await adapter.one(
        'SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM exam_attempt WHERE exam_id = ?',
        [examId]
      );

      const savedCrops = [];
      const sheetId = await adapter.transaction(async (tx) => { const adapter = tx;
        // 落盘原图
        let originalKey = null, rectifiedKey = null, cropKey = null;
        const savedOriginal = saveImage(original_image, 'sheet_orig');
        if (savedOriginal) { originalKey = savedOriginal.key; rectifiedKey = savedOriginal.key; }
        // 纸缘裁切拉正图（清纸/配准前），复核溯源用
        const savedCrop = crop_image ? saveImage(crop_image, 'sheet_crop') : null;
        if (savedCrop) cropKey = savedCrop.key;

        // 建 attempt（单卡单人；后续可人工 rebind）
        const att = await adapter.run(
          `INSERT INTO exam_attempt (exam_id, student_id, attempt_no, status, card_count)
           VALUES (?, ?, ?, 'incomplete', 1)`,
          [examId, studentId, attemptNoRow.n]
        );
        const attemptId = att.lastId;

        // 建 sheet
        const sh = await adapter.run(
          `INSERT INTO sheets (exam_id, attempt_id, card_no, template_id, student_id, original_key, rectified_key, crop_key, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'segmented')`,
          [examId, attemptId, card_no || 1, template_id || null, studentId, originalKey, rectifiedKey, cropKey]
        );
        const newSheetId = sh.lastId;

        // 逐个切图落盘并入库；box 里附带 part/qno/type 供识别阶段使用
        for (let i = 0; i < crops.length; i++) {
          const c = crops[i];
          const saved = saveImage(c.image, 'crop');
          if (!saved) continue;
          const part = String(c.part == null ? '' : c.part);
          const qno = String(c.qno == null ? '' : c.qno);
          const channel = c.channel || (c.type === 'choice' ? 'omr' : 'multimodal');
          const boxMeta = {
            part,
            qno,
            type: c.type || (channel === 'omr' ? 'choice' : 'subjective'),
            channel,
            rect: c.box || null,
            mergedFrom: c.mergedFrom || [],
          };
          const matchedQ = questions.find(q =>
            aiVision.keyOf(q.part, q.q_no) === aiVision.keyOf(part, qno)
          );
          const sectionId = matchedQ ? matchedQ.id : null;
          const cr = await adapter.run(
            `INSERT INTO crops (sheet_id, section_id, image_key, box) VALUES (?, ?, ?, ?)`,
            [newSheetId, sectionId, saved.key, JSON.stringify(boxMeta)]
          );
          savedCrops.push({
            id: cr.lastId,
            part, qno, channel,
            section_id: sectionId,
            image_key: saved.key,
          });
        }

        return newSheetId;
      });

      res.status(201).json({
        success: true,
        sheetId,
        attemptId: (await adapter.one('SELECT attempt_id FROM sheets WHERE id = ?', [sheetId])).attempt_id,
        crops: savedCrops,
      });
    } catch (err) {
      console.error('[scans] save sheet error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── 一次性提交某张卡的所有切图给 AI 识别并按 part+qno 核对写分 ──
  router.post('/sheets/:sheetId/recognize', async (req, res) => {
    try {
      const sheetId = Number(req.params.sheetId);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const sheet = await adapter.one(
        `SELECT sh.*, e.school_id, e.full_score FROM sheets sh
         INNER JOIN exams e ON e.id = sh.exam_id
         WHERE sh.id = ?`,
        [sheetId]
      );
      if (!sheet) return res.status(404).json({ error: '答题卡不存在' });
      if (sheet.school_id !== schoolId) return res.status(403).json({ error: '无权操作该答题卡' });

      const crops = await adapter.all('SELECT * FROM crops WHERE sheet_id = ? ORDER BY id', [sheetId]);
      if (!crops.length) return res.status(400).json({ error: '该答题卡没有可识别的切图' });

      const questions = await adapter.all(
        'SELECT * FROM questions WHERE exam_id = ? ORDER BY order_no',
        [sheet.exam_id]
      );

      // 组装切图元数据：从 box 还原 part/qno/channel，从磁盘读回图片
      const allCropMeta = crops.map(c => {
        let meta = {};
        try { meta = JSON.parse(c.box || '{}'); } catch (e) { /* ignore */ }
        const q = questions.find(x => x.id === c.section_id);
        return {
          id: c.id,
          part: meta.part != null ? meta.part : (q ? q.part : ''),
          qno: meta.qno != null ? meta.qno : (q ? q.q_no : ''),
          channel: meta.channel || (q ? q.channel : 'multimodal'),
          type: meta.type,
          imageDataUrl: readAsDataUrl(c.image_key),
        };
      }).filter(c => c.imageDataUrl);

      // 学生信息切片单独识别（涂黑学号 + 手写学校/班级/姓名），不参与判分
      const studentCrop = allCropMeta.find(c => c.type === 'student') || null;
      const cropMeta = allCropMeta.filter(c => c.type !== 'student');

      // 首读即冻结：本卡已有读出学号/姓名的学生信息识别记录时直接复用，重跑不再重掷
      let frozenStudent = null;
      if (studentCrop) {
        const fr = await adapter.one(
          'SELECT raw, confidence, engine_version FROM recognitions WHERE crop_id = ? ORDER BY id DESC LIMIT 1',
          [studentCrop.id]
        );
        if (fr) {
          try {
            const d = JSON.parse(fr.raw || '{}');
            if (d.kind === 'student_info' && (d.student_no || d.name)) {
              frozenStudent = {
                student_no: d.student_no || '', name: d.name || '',
                school: d.school || '', class_name: d.class_name || '', school_class: (d.school || '') + (d.class_name || ''),
                recognized: d.recognized || '', confidence: fr.confidence || 0,
                engine: fr.engine_version || 'frozen',
                student_id: d.student_id || null, bound: !!d.bound,
              };
            }
          } catch (e) { /* 记录损坏视为无冻结 */ }
        }
      }

      // 学生信息切片与答题切图一次性提交 AI，要求 JSON 直出；首读冻结时不再提交学生信息切片
      const ai = await aiVision.recognize({
        adapter,
        teacherId,
        questions,
        cropMeta,
        studentCrop: frozenStudent ? null : studentCrop,
      });
      const studentInfoRes = frozenStudent || ai.studentInfo || null;

      let studentInfo = {
        student_no: '', name: '', school: '', class_name: '', school_class: '',
        recognized: '', confidence: 0, engine: null,
        student_id: null, bound: false,
      };
      if (studentInfoRes) {
        Object.assign(studentInfo, studentInfoRes);
        if (studentInfo.student_no) {
          let stu = await adapter.one(
            'SELECT id, name, class_name FROM students WHERE school_id = ? AND student_no = ?',
            [schoolId, studentInfo.student_no]
          );
          if (stu) {
            const patchName = !stu.name && studentInfo.name ? studentInfo.name : stu.name;
            const patchClass = !stu.class_name && (studentInfo.class_name || studentInfo.school_class)
              ? (studentInfo.class_name || studentInfo.school_class) : stu.class_name;
            if (patchName !== stu.name || patchClass !== stu.class_name) {
              await adapter.run('UPDATE students SET name = ?, class_name = ? WHERE id = ?',
                [patchName, patchClass, stu.id]);
            }
          } else {
            const ins = await adapter.run(
              `INSERT INTO students (school_id, student_no, name, class_name)
               VALUES (?, ?, ?, ?)`,
              [schoolId, studentInfo.student_no,
               studentInfo.name || '未命名学生',
               studentInfo.class_name || studentInfo.school_class || null]
            );
            stu = { id: ins.lastId };
          }
          studentInfo.student_id = stu.id;
          studentInfo.bound = true;
          await adapter.run(
            'INSERT OR IGNORE INTO exam_students (exam_id, student_id) VALUES (?, ?)',
            [sheet.exam_id, stu.id]
          );
        }
      }

      // 识别结果按 part+qno 核对后写入 recognitions 与 score_items
      const now = new Date().toISOString();
      const scoreResults = [];
      await adapter.transaction(async (tx) => { const adapter = tx;
        // 重复识别视为重来：先清掉本卡旧的评分项与识别记录，避免总分翻倍
        await adapter.run(
          'DELETE FROM recognitions WHERE crop_id IN (SELECT id FROM crops WHERE sheet_id = ?)',
          [sheetId]
        );
        await adapter.run('DELETE FROM score_items WHERE sheet_id = ?', [sheetId]);

        for (const r of ai.results) {
          const crop = cropMeta[r.crop_index];
          if (crop && crop.id) {
            await adapter.run(
              `INSERT INTO recognitions (crop_id, channel, raw, confidence, engine_version)
               VALUES (?, ?, ?, ?, ?)`,
              [crop.id, r.channel || (r.q_type === 'choice' ? 'omr' : 'multimodal'),
               JSON.stringify({
                 recognized: r.recognized,
                 student_answer: r.student_answer,
                 correct: r.correct,
                 question_id: r.question_id,
                 ...(Array.isArray(r.lines) && r.lines.length ? { lines: r.lines } : {}),
                 ...(Array.isArray(r.errors) && r.errors.length ? { errors: r.errors } : {}),
               }),
               r.confidence, ai.engine]
            );
          }
          if (r.question_id) {
            await adapter.run(
              `INSERT INTO score_items (sheet_id, section_id, ai_score, ai_confidence, final_score, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [sheetId, r.question_id, r.score, r.confidence, r.score, now]
            );
          }
          const stdQ = questions.find(q => q.id === r.question_id);
          scoreResults.push({
            question_id: r.question_id,
            part: r.part,
            q_no: r.q_no,
            q_type: r.q_type,
            recognized: String(r.recognized || '').slice(0, 400),
            standard_answer: stdQ ? stdQ.answer : null,
            student_answer: r.student_answer,
            correct: r.correct,
            score: r.score,
            full: r.per_score,
            confidence: r.confidence,
            scoreSource: r.scoreSource || null,
            lines: Array.isArray(r.lines) ? r.lines : [],
            errors: Array.isArray(r.errors) ? r.errors : [],
          });
        }

        // 汇总该卡总分，回写 attempt
        const totalRow = await adapter.one(
          'SELECT COALESCE(SUM(final_score),0) AS total FROM score_items WHERE sheet_id = ?',
          [sheetId]
        );
        const total = totalRow.total;

        // 学生信息识别结果：写入 recognitions（与该学生切片关联）+ registration_conf
        if (studentCrop) {
          await adapter.run(
            `INSERT INTO recognitions (crop_id, channel, raw, confidence, engine_version)
             VALUES (?, 'multimodal', ?, ?, ?)`,
            [studentCrop.id,
             JSON.stringify({
               kind: 'student_info',
               student_no: studentInfo.student_no,
               name: studentInfo.name,
               school: studentInfo.school,
               class_name: studentInfo.class_name || studentInfo.school_class,
               recognized: studentInfo.recognized,
               bound: studentInfo.bound,
               student_id: studentInfo.student_id,
             }),
             studentInfo.confidence || null,
             studentInfo.engine || 'ocr']
          );
        }
        await adapter.run(
          `UPDATE sheets SET status = 'pending_review', updated_at = ?,
             student_id = COALESCE(?, student_id), registration_conf = COALESCE(?, registration_conf)
           WHERE id = ?`,
          [now, studentInfo.student_id || null,
           studentInfo.student_no ? studentInfo.confidence : null, sheetId]
        );
        if (sheet.attempt_id) {
          await adapter.run(
            `UPDATE exam_attempt SET total_score = ?, status = 'reviewing', card_count = 1,
               missing_cards = NULL, student_id = COALESCE(?, student_id) WHERE id = ?`,
            [total, studentInfo.student_id || null, sheet.attempt_id]
          );
        }
        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [schoolId, teacherId, 'scan.ai_recognize', 'sheet', sheetId,
           JSON.stringify({ engine: ai.engine, items: ai.results.length, total,
                            student_no: studentInfo.student_no, student_id: studentInfo.student_id })]
        );
      });

      const fullScore = await adapter.one(
        'SELECT COALESCE(SUM(final_score),0) AS total FROM score_items WHERE sheet_id = ?',
        [sheetId]
      );

      res.json({
        success: true,
        sheetId,
        attemptId: sheet.attempt_id,
        engine: ai.engine,
        items: scoreResults,
        total: fullScore.total,
        fullScore: sheet.full_score,
        studentInfo,
      });
    } catch (err) {
      console.error('[scans] recognize error:', err);
      if (err.code === 'NO_API_KEY') return res.status(400).json({ error: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // ── P1.5 认卡与归人：按卡序切分答卷 + 身份绑定预览 ──────────────
  // body: { pages: [{ sheet_id, card_no_hint?, student_no_hint? }], bind_mode?, id_mode?, missing_policy? }
  // 返回切分预览（几份答卷、每份哪些卡、缺卡情况），教师确认后再触发判分
  router.post('/sessions/:id/recognize', async (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const session = await adapter.one(
        'SELECT * FROM scan_sessions WHERE id = ? AND school_id = ?',
        [sessionId, schoolId]
      );
      if (!session) return res.status(404).json({ error: '扫描会话不存在' });

      const { pages, bind_mode, id_mode, missing_policy } = req.body;
      if (!Array.isArray(pages) || pages.length === 0) {
        return res.status(400).json({ error: 'pages 不能为空' });
      }

      // 解析卡序配置
      const cardOrder = session.card_order ? JSON.parse(session.card_order) : [];
      const expectedCardNos = cardOrder.map(c => c.card_no).sort((a, b) => a - b);
      const firstCardNo = expectedCardNos.length ? expectedCardNos[0] : 1;
      const effectiveBindMode = bind_mode || session.bind_mode || 'order';
      const effectiveIdMode = id_mode || session.id_mode || 'printed';
      const effectiveMissingPolicy = missing_policy || session.missing_policy || 'block';

      // 获取考试信息与学生名单（用于顺序绑定）
      const exam = await adapter.one('SELECT * FROM exams WHERE id = ?', [session.exam_id]);
      if (!exam) return res.status(404).json({ error: '考试项目不存在' });

      const roster = await adapter.all(
        `SELECT es.student_id, s.student_no, s.name, es.seat_no
         FROM exam_students es
         INNER JOIN students s ON s.id = es.student_id
         WHERE es.exam_id = ?
         ORDER BY es.seat_no, s.student_no`,
        [session.exam_id]
      );

      // ① 认卡型：为每页确定 card_no
      const pagesWithCard = pages.map((p, idx) => {
        let cardNo = p.card_no_hint;
        // 如果未提供 hint，尝试从 sheet 记录读取
        if (cardNo == null && p.sheet_id) {
          // 后续可从 DB 查 sheet.card_no，这里先用顺序推断
          cardNo = expectedCardNos[idx % expectedCardNos.length] || 1;
        }
        return { ...p, page_index: idx, card_no: cardNo || firstCardNo };
      });

      // ② 切答卷：遇 first_card 开新 attempt，后续卡按卡行顺序归入当前 attempt
      const attempts = [];
      let currentAttempt = null;

      for (const page of pagesWithCard) {
        if (page.card_no === firstCardNo) {
          // 新答卷开始
          if (currentAttempt) attempts.push(currentAttempt);
          currentAttempt = {
            attempt_index: attempts.length,
            cards: [],
            student_id: null,
            student_no: page.student_no_hint || null,
            missing_cards: [],
            status: 'incomplete',
          };
        }
        if (!currentAttempt) {
          // 首张卡不是 first_card，创建临时 attempt
          currentAttempt = {
            attempt_index: attempts.length,
            cards: [],
            student_id: null,
            student_no: page.student_no_hint || null,
            missing_cards: [firstCardNo],
            status: 'incomplete',
          };
        }
        currentAttempt.cards.push({
          sheet_id: page.sheet_id,
          card_no: page.card_no,
          page_index: page.page_index,
        });
      }
      if (currentAttempt) attempts.push(currentAttempt);

      // ③ 检查缺卡：每个 attempt 应包含 expectedCardNos 中的所有卡
      for (const att of attempts) {
        const presentCards = new Set(att.cards.map(c => c.card_no));
        att.missing_cards = expectedCardNos.filter(cn => !presentCards.has(cn));
        att.card_count = att.cards.length;
        att.status = att.missing_cards.length === 0 ? 'complete' : 'incomplete';
      }

      // ④ 绑身份：根据 bind_mode 分配 student_id
      if (effectiveBindMode === 'order' && roster.length > 0) {
        // 顺序对名单：第 N 份 = 名单第 N 人
        for (let i = 0; i < attempts.length; i++) {
          if (i < roster.length) {
            attempts[i].student_id = roster[i].student_id;
            attempts[i].student_no = roster[i].student_no;
            attempts[i].student_name = roster[i].name;
          }
        }
      } else if (effectiveBindMode === 'barcode') {
        // 读卡面学号条码：从 student_no_hint 匹配
        for (const att of attempts) {
          if (att.student_no) {
            const match = roster.find(r => r.student_no === att.student_no);
            if (match) {
              att.student_id = match.student_id;
              att.student_name = match.name;
            }
          }
        }
      }
      // manual 模式：不自动绑定，留待教师复核时手动处理

      // ⑤ 缺卡兜底策略
      const incompleteAttempts = attempts.filter(a => a.status === 'incomplete');
      let blockPublish = false;
      if (effectiveMissingPolicy === 'block' && incompleteAttempts.length > 0) {
        blockPublish = true;
      }

      // 构建预览响应（不落库，等教师确认后再执行）
      const preview = {
        session_id: sessionId,
        exam_id: session.exam_id,
        exam_name: exam.name,
        total_pages: pages.length,
        total_attempts: attempts.length,
        expected_cards_per_attempt: expectedCardNos.length,
        bind_mode: effectiveBindMode,
        id_mode: effectiveIdMode,
        missing_policy: effectiveMissingPolicy,
        block_publish: blockPublish,
        attempts: attempts.map((att, i) => ({
          attempt_index: i,
          attempt_no: i + 1,
          student_id: att.student_id,
          student_no: att.student_no,
          student_name: att.student_name || null,
          card_count: att.card_count,
          missing_cards: att.missing_cards,
          status: att.status,
          cards: att.cards,
        })),
        summary: {
          complete: attempts.filter(a => a.status === 'complete').length,
          incomplete: incompleteAttempts.length,
          bound: attempts.filter(a => a.student_id != null).length,
          unbound: attempts.filter(a => a.student_id == null).length,
        },
      };

      res.json({ success: true, preview });
    } catch (err) {
      console.error('[scans] recognize/split error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── P1.5 确认切分结果并落库（教师核对预览后调用）────────────────
  // body: { attempts: [{ attempt_index, student_id?, cards: [{ sheet_id, card_no }] }] }
  router.post('/sessions/:id/confirm-split', async (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;

      const session = await adapter.one(
        'SELECT * FROM scan_sessions WHERE id = ? AND school_id = ?',
        [sessionId, schoolId]
      );
      if (!session) return res.status(404).json({ error: '扫描会话不存在' });

      const { attempts } = req.body;
      if (!Array.isArray(attempts) || attempts.length === 0) {
        return res.status(400).json({ error: 'attempts 不能为空' });
      }

      const examId = session.exam_id;
      const createdAttempts = [];

      await adapter.transaction(async (tx) => { const adapter = tx;
        for (const att of attempts) {
          // 获取 attempt_no
          const noRow = await adapter.one(
            'SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM exam_attempt WHERE exam_id = ?',
            [examId]
          );

          const missingCards = att.missing_cards && att.missing_cards.length
            ? JSON.stringify(att.missing_cards) : null;
          const status = att.missing_cards && att.missing_cards.length > 0 ? 'incomplete' : 'complete';

          const attResult = await adapter.run(
            `INSERT INTO exam_attempt (exam_id, student_id, attempt_no, status, card_count, missing_cards)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [examId, att.student_id || null, noRow.n, status,
             att.cards ? att.cards.length : 0, missingCards]
          );
          const attemptId = attResult.lastId;

          // 更新每个 sheet 的 attempt_id 和 card_no
          if (Array.isArray(att.cards)) {
            for (const card of att.cards) {
              await adapter.run(
                'UPDATE sheets SET attempt_id = ?, card_no = ?, student_id = COALESCE(?, student_id) WHERE id = ?',
                [attemptId, card.card_no, att.student_id || null, card.sheet_id]
              );
            }
          }

          createdAttempts.push({ attempt_id: attemptId, attempt_no: noRow.n, status });
        }

        // 审计日志
        await adapter.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [schoolId, teacherId, 'scan.confirm_split', 'scan_session', sessionId,
           JSON.stringify({ attempts: createdAttempts.length })]
        );
      });

      res.json({ success: true, session_id: sessionId, attempts: createdAttempts });
    } catch (err) {
      console.error('[scans] confirm-split error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createScansRouter };
