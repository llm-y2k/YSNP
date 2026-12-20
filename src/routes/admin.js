/**
 * routes/admin.js — 校级管理员后台接口
 * 全部路由前置 requireAdmin；所有查询按 req.schoolId 隔离，按 ID 定位的记录显式比对 school_id。
 * 管理员对教师业务只读：本文件只提供账号管理（建/禁/改密/换角色）与审计查询，不碰 exams/sheets/scores 的写操作。
 * 学校管理（/schools*）额外要求平台管理员：可跨校建学校、改名称/状态、建该校首个管理员。
 */
const express = require('express');
const crypto = require('crypto');
const { scryptHash } = require('../db/seed');
const { requireAdmin, requirePlatformAdmin } = require('../middleware/auth');

// UTC 'YYYY-MM-DD HH:MM:SS'，与 SQLite datetime('now') 同格式，PG TIMESTAMP 亦可比较
function utcStamp(d = new Date()) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
function daysAgoStamp(n) {
  return utcStamp(new Date(Date.now() - n * 86400000));
}

// 16 位随机口令：大小写+数字+符号，避免易混字符
const PWD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function generatePassword(len = 16) {
  const bytes = crypto.randomBytes(len);
  let pwd = '';
  for (let i = 0; i < len; i++) pwd += PWD_ALPHABET[bytes[i] % PWD_ALPHABET.length];
  // 保证至少一个符号
  return pwd.slice(0, len - 1) + '!';
}

async function writeAudit(adapter, { schoolId, actorId, action, entity, entityId, before, after }) {
  await adapter.run(
    `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, before, after)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [schoolId, actorId, action, entity, entityId ?? null,
     before != null ? JSON.stringify(before) : null,
     after != null ? JSON.stringify(after) : null]
  );
}

// 学校代码：大写字母/数字/短横，登录时作为租户标识
const SCHOOL_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;

function createAdminRouter(adapter) {
  const router = express.Router();
  router.use(requireAdmin);

  // 平台管理员标记以数据库为准，撤销后立即生效（不等 token 过期）
  async function isPlatformAdminNow(teacherId) {
    const row = await adapter.one(
      "SELECT is_platform_admin FROM teachers WHERE id = ? AND role = 'admin' AND status = 'active'",
      [teacherId]
    );
    return !!row && Number(row.is_platform_admin) === 1;
  }

  // 平台管理员可跨校操作教师；校级管理员仅限本校
  async function getScopedTeacher(req, teacherId) {
    const t = await adapter.one('SELECT * FROM teachers WHERE id = ?', [teacherId]);
    if (!t) return null;
    if (Number(t.school_id) === Number(req.schoolId)) return t;
    if (req.platformAdmin && (await isPlatformAdminNow(req.teacherId))) return t;
    return null;
  }

  // 解析本次请求作用的学校：显式 school_id 仅平台管理员可用
  async function resolveScopeSchool(req, res, explicit) {
    const ownSchoolId = Number(req.schoolId);
    if (explicit == null || explicit === '') return ownSchoolId;
    const wanted = Number(explicit);
    if (!Number.isInteger(wanted) || wanted <= 0) {
      res.status(400).json({ error: 'school_id 非法' });
      return null;
    }
    if (wanted === ownSchoolId) return ownSchoolId;
    if (!req.platformAdmin || !(await isPlatformAdminNow(req.teacherId))) {
      res.status(403).json({ error: '只能管理本校数据' });
      return null;
    }
    const school = await adapter.one('SELECT id FROM schools WHERE id = ?', [wanted]);
    if (!school) {
      res.status(404).json({ error: '学校不存在' });
      return null;
    }
    return wanted;
  }

  // ── A9 学校列表（平台管理员）───────────────────────────────────
  router.get('/schools', requirePlatformAdmin, async (req, res) => {
    try {
      if (!(await isPlatformAdminNow(req.teacherId))) {
        return res.status(403).json({ error: '需要平台管理员权限（可跨校管理学校）' });
      }
      const keyword = (req.query.keyword || '').trim();
      const status = req.query.status;
      const where = [];
      const params = [];
      if (keyword) { where.push('(s.code LIKE ? OR s.name LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`); }
      if (status === 'active' || status === 'disabled') { where.push('s.status = ?'); params.push(status); }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const items = await adapter.all(
        `SELECT s.id, s.code, s.name, s.status, s.created_at,
                (SELECT COUNT(*) FROM teachers t WHERE t.school_id = s.id) AS teacher_count,
                (SELECT COUNT(*) FROM teachers t WHERE t.school_id = s.id AND t.role = 'admin' AND t.status = 'active') AS admin_count,
                (SELECT COUNT(*) FROM exams e WHERE e.school_id = s.id) AS exam_count,
                (SELECT COUNT(*) FROM templates tp WHERE tp.school_id = s.id) AS template_count
         FROM schools s ${whereSql}
         ORDER BY s.id`,
        params
      );

      res.json({
        success: true,
        items: items.map((s) => ({
          id: s.id, code: s.code, name: s.name, status: s.status, createdAt: s.created_at,
          teacherCount: Number(s.teacher_count), adminCount: Number(s.admin_count),
          examCount: Number(s.exam_count), templateCount: Number(s.template_count),
        })),
      });
    } catch (err) {
      console.error('[admin] list schools error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A9 新建学校 ────────────────────────────────────────────────
  router.post('/schools', requirePlatformAdmin, async (req, res) => {
    try {
      if (!(await isPlatformAdminNow(req.teacherId))) {
        return res.status(403).json({ error: '需要平台管理员权限（可跨校管理学校）' });
      }
      const { name } = req.body || {};
      const code = String(req.body?.code || '').trim().toUpperCase();
      if (!SCHOOL_CODE_RE.test(code)) {
        return res.status(400).json({ error: '学校代码需为 2-32 位大写字母、数字、下划线或短横，且以字母或数字开头' });
      }
      if (!name || !name.trim()) return res.status(400).json({ error: '请填写学校名称' });

      const dup = await adapter.one('SELECT id FROM schools WHERE code = ?', [code]);
      if (dup) return res.status(409).json({ error: '该学校代码已存在' });

      const result = await adapter.run(
        "INSERT INTO schools (code, name, status, created_at) VALUES (?, ?, 'active', ?)",
        [code, name.trim(), utcStamp()]
      );
      const schoolId = result.lastId;

      await writeAudit(adapter, {
        schoolId, actorId: req.teacherId, action: 'school.create', entity: 'school', entityId: schoolId,
        after: { code, name: name.trim(), status: 'active' },
      });

      res.status(201).json({ success: true, id: schoolId, school: { id: schoolId, code, name: name.trim(), status: 'active' } });
    } catch (err) {
      console.error('[admin] create school error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A9 编辑学校（名称 / 启用状态）───────────────────────────────
  router.patch('/schools/:id', requirePlatformAdmin, async (req, res) => {
    try {
      if (!(await isPlatformAdminNow(req.teacherId))) {
        return res.status(403).json({ error: '需要平台管理员权限（可跨校管理学校）' });
      }
      const schoolId = Number(req.params.id);
      const school = await adapter.one('SELECT * FROM schools WHERE id = ?', [schoolId]);
      if (!school) return res.status(404).json({ error: '学校不存在' });

      const { name, status } = req.body || {};
      const before = { name: school.name, status: school.status };
      const updates = [];
      const params = [];

      if (name != null && name.trim() && name.trim() !== school.name) {
        updates.push('name = ?'); params.push(name.trim());
      }
      if (status != null && (status === 'active' || status === 'disabled') && status !== school.status) {
        // 停用自己所属学校会导致平台管理员无法登录，直接拒绝
        if (status === 'disabled' && schoolId === Number(req.schoolId)) {
          return res.status(409).json({ error: '不能停用你自己所属的学校' });
        }
        updates.push('status = ?'); params.push(status);
      }
      if (updates.length === 0) return res.status(400).json({ error: '没有需要更新的字段' });

      await adapter.run(`UPDATE schools SET ${updates.join(', ')} WHERE id = ?`, [...params, schoolId]);
      const afterRow = await adapter.one('SELECT name, status FROM schools WHERE id = ?', [schoolId]);
      await writeAudit(adapter, {
        schoolId, actorId: req.teacherId, action: 'school.update', entity: 'school', entityId: schoolId,
        before, after: { name: afterRow.name, status: afterRow.status },
      });

      res.json({ success: true, school: { id: schoolId, code: school.code, ...afterRow } });
    } catch (err) {
      console.error('[admin] patch school error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A9 为指定学校创建管理员账号（含首个管理员）──────────────────
  router.post('/schools/:id/admins', requirePlatformAdmin, async (req, res) => {
    try {
      if (!(await isPlatformAdminNow(req.teacherId))) {
        return res.status(403).json({ error: '需要平台管理员权限（可跨校管理学校）' });
      }
      const schoolId = Number(req.params.id);
      const school = await adapter.one('SELECT * FROM schools WHERE id = ?', [schoolId]);
      if (!school) return res.status(404).json({ error: '学校不存在' });

      const { employee_no, name } = req.body || {};
      let { password } = req.body || {};
      if (!employee_no || !employee_no.trim()) return res.status(400).json({ error: '请填写工号' });
      if (!name || !name.trim()) return res.status(400).json({ error: '请填写姓名' });

      const dup = await adapter.one(
        'SELECT id FROM teachers WHERE school_id = ? AND employee_no = ?',
        [schoolId, employee_no.trim()]
      );
      if (dup) return res.status(409).json({ error: '该工号在此学校已存在' });

      const generated = !password;
      if (generated) password = generatePassword();
      else if (String(password).length < 8) return res.status(400).json({ error: '密码至少 8 位' });

      const result = await adapter.run(
        `INSERT INTO teachers (school_id, employee_no, name, role, status, created_at)
         VALUES (?, ?, ?, 'admin', 'active', ?)`,
        [schoolId, employee_no.trim(), name.trim(), utcStamp()]
      );
      const teacherId = result.lastId;

      const { salt, hash } = scryptHash(password);
      await adapter.run(
        'INSERT INTO credentials (teacher_id, salt, password_hash, algorithm) VALUES (?, ?, ?, ?)',
        [teacherId, salt, hash, 'scrypt']
      );

      await writeAudit(adapter, {
        schoolId, actorId: req.teacherId, action: 'school.create_admin', entity: 'teacher', entityId: teacherId,
        after: { school_code: school.code, employee_no: employee_no.trim(), name: name.trim(), role: 'admin' },
      });

      res.status(201).json({
        success: true, id: teacherId, schoolCode: school.code,
        password: generated ? password : undefined,
        generated,
      });
    } catch (err) {
      console.error('[admin] create school admin error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A1 运营仪表盘聚合 ──────────────────────────────────────────
  router.get('/overview', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const d7 = daysAgoStamp(7);
      const d30 = daysAgoStamp(30);

      const teachers = await adapter.one(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status='active' THEN 1 ELSE 0 END),0) AS active,
                COALESCE(SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END),0) AS admins,
                COALESCE(SUM(CASE WHEN last_login_at >= ? THEN 1 ELSE 0 END),0) AS active7d
         FROM teachers WHERE school_id = ?`,
        [d7, schoolId]
      );

      const exams = await adapter.one(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status='draft' THEN 1 ELSE 0 END),0) AS draft,
                COALESCE(SUM(CASE WHEN status IN ('collecting','grading','reviewing') THEN 1 ELSE 0 END),0) AS active,
                COALESCE(SUM(CASE WHEN status='published' THEN 1 ELSE 0 END),0) AS published
         FROM exams WHERE school_id = ?`,
        [schoolId]
      );

      const sheets = await adapter.one(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN s.created_at >= ? THEN 1 ELSE 0 END),0) AS week_new
         FROM sheets s JOIN exams e ON e.id = s.exam_id
         WHERE e.school_id = ?`,
        [d7, schoolId]
      );

      // AI 调用以 recognitions 行数近似（每条对应一次模型/OMR 识别）
      const ai = await adapter.one(
        `SELECT COUNT(*) AS calls30d,
                COALESCE(SUM(CASE WHEN r.confidence IS NOT NULL AND r.confidence < 0.6 THEN 1 ELSE 0 END),0) AS low_conf30d
         FROM recognitions r
         JOIN crops c ON c.id = r.crop_id
         JOIN sheets s ON s.id = c.sheet_id
         JOIN exams e ON e.id = s.exam_id
         WHERE e.school_id = ? AND r.created_at >= ?`,
        [schoolId, d30]
      );

      // jobs 无 school_id（基础设施队列），全局统计
      const jobRows = await adapter.all('SELECT status, COUNT(*) AS c FROM jobs GROUP BY status');
      const jobs = { queued: 0, running: 0, failed: 0, done: 0 };
      for (const r of jobRows) {
        const k = r.status === 'succeeded' || r.status === 'done' ? 'done' : r.status;
        if (k in jobs) jobs[k] = Number(r.c);
      }

      const auditWarn = await adapter.one(
        `SELECT COUNT(*) AS c FROM audit_logs
         WHERE school_id = ? AND created_at >= ? AND action LIKE 'score.%'`,
        [schoolId, d7]
      );

      // 近 14 天答题卡采集趋势
      const trendRows = await adapter.all(
        `SELECT substr(s.created_at,1,10) AS day, COUNT(*) AS c
         FROM sheets s JOIN exams e ON e.id = s.exam_id
         WHERE e.school_id = ? AND s.created_at >= ?
         GROUP BY substr(s.created_at,1,10) ORDER BY day`,
        [schoolId, daysAgoStamp(14)]
      );

      // 教师工作量 Top10（按归属答题卡数）
      const topTeachers = await adapter.all(
        `SELECT t.id, t.name, COUNT(s.id) AS sheets
         FROM teachers t
         LEFT JOIN exams e ON e.created_by = t.id AND e.school_id = t.school_id
         LEFT JOIN sheets s ON s.exam_id = e.id
         WHERE t.school_id = ?
         GROUP BY t.id, t.name
         ORDER BY sheets DESC LIMIT 10`,
        [schoolId]
      );

      res.json({
        success: true,
        overview: {
          teachers: {
            total: Number(teachers.total), active: Number(teachers.active),
            admins: Number(teachers.admins), active7d: Number(teachers.active7d),
          },
          exams: {
            total: Number(exams.total), draft: Number(exams.draft),
            active: Number(exams.active), published: Number(exams.published),
          },
          sheets: { total: Number(sheets.total), weekNew: Number(sheets.week_new) },
          ai: {
            calls30d: Number(ai.calls30d), lowConf30d: Number(ai.low_conf30d),
            failRate30d: Number(ai.calls30d) > 0
              ? Math.round((Number(ai.low_conf30d) / Number(ai.calls30d)) * 1000) / 10
              : 0,
          },
          jobs,
          auditWarn7d: Number(auditWarn.c),
          trend: trendRows.map((r) => ({ day: r.day, count: Number(r.c) })),
          topTeachers: topTeachers.map((r) => ({ id: r.id, name: r.name, sheets: Number(r.sheets) })),
        },
      });
    } catch (err) {
      console.error('[admin] overview error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A2 教师列表 ────────────────────────────────────────────────
  router.get('/teachers', async (req, res) => {
    try {
      const schoolId = await resolveScopeSchool(req, res, req.query.school_id);
      if (schoolId == null) return;
      const keyword = (req.query.keyword || '').trim();
      const role = req.query.role;
      const status = req.query.status;
      const page = Math.max(parseInt(req.query.page || '1', 10), 1);
      const size = Math.min(Math.max(parseInt(req.query.size || '20', 10), 1), 100);
      const offset = (page - 1) * size;

      const where = ['t.school_id = ?'];
      const params = [schoolId];
      if (keyword) {
        where.push('(t.employee_no LIKE ? OR t.name LIKE ?)');
        params.push(`%${keyword}%`, `%${keyword}%`);
      }
      if (role === 'admin' || role === 'teacher') { where.push('t.role = ?'); params.push(role); }
      if (status === 'active' || status === 'disabled') { where.push('t.status = ?'); params.push(status); }
      const whereSql = where.join(' AND ');

      const totalRow = await adapter.one(`SELECT COUNT(*) AS c FROM teachers t WHERE ${whereSql}`, params);
      const items = await adapter.all(
        `SELECT t.id, t.employee_no, t.name, t.role, t.status, t.last_login_at, t.created_at,
                t.school_id, s.code AS school_code, s.name AS school_name,
                (SELECT COUNT(*) FROM exams e WHERE e.created_by = t.id) AS exam_count
         FROM teachers t LEFT JOIN schools s ON s.id = t.school_id
         WHERE ${whereSql}
         ORDER BY t.id LIMIT ? OFFSET ?`,
        [...params, size, offset]
      );

      res.json({
        success: true, page, size, schoolId, total: Number(totalRow.c),
        items: items.map((t) => ({
          id: t.id, employeeNo: t.employee_no, name: t.name, role: t.role,
          status: t.status, lastLoginAt: t.last_login_at, createdAt: t.created_at,
          schoolId: t.school_id, schoolCode: t.school_code, schoolName: t.school_name,
          examCount: Number(t.exam_count),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── A2 新建教师 ────────────────────────────────────────────────
  router.post('/teachers', async (req, res) => {
    try {
      const schoolId = await resolveScopeSchool(req, res, req.body?.school_id);
      if (schoolId == null) return;
      const actorId = req.teacherId;
      const { employee_no, name, role } = req.body;
      let { password } = req.body;

      if (!employee_no || !employee_no.trim()) return res.status(400).json({ error: '请填写工号' });
      if (!name || !name.trim()) return res.status(400).json({ error: '请填写姓名' });
      const finalRole = role === 'admin' ? 'admin' : 'teacher';

      const dup = await adapter.one(
        'SELECT id FROM teachers WHERE school_id = ? AND employee_no = ?',
        [schoolId, employee_no.trim()]
      );
      if (dup) return res.status(409).json({ error: '该工号已存在' });

      const generated = !password;
      if (generated) password = generatePassword();

      const result = await adapter.run(
        `INSERT INTO teachers (school_id, employee_no, name, role, status, created_at)
         VALUES (?, ?, ?, ?, 'active', ?)`,
        [schoolId, employee_no.trim(), name.trim(), finalRole, utcStamp()]
      );
      const teacherId = result.lastId;

      const { salt, hash } = scryptHash(password);
      await adapter.run(
        'INSERT INTO credentials (teacher_id, salt, password_hash, algorithm) VALUES (?, ?, ?, ?)',
        [teacherId, salt, hash, 'scrypt']
      );

      await writeAudit(adapter, {
        schoolId, actorId, action: 'teacher.create', entity: 'teacher', entityId: teacherId,
        after: { employee_no: employee_no.trim(), name: name.trim(), role: finalRole },
      });

      res.status(201).json({
        success: true, id: teacherId,
        // 随机生成的口令只在此响应返回一次，不落库明文、不打日志
        password: generated ? password : undefined,
        generated,
      });
    } catch (err) {
      console.error('[admin] create teacher error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A2 编辑教师（姓名/角色/状态）────────────────────────────────
  router.patch('/teachers/:id', async (req, res) => {
    try {
      const actorId = req.teacherId;
      const targetId = Number(req.params.id);
      const target = await getScopedTeacher(req, targetId);
      if (!target) return res.status(404).json({ error: '教师不存在或无权管理' });
      // 审计与"最后一名管理员"校验都按目标教师所属学校计
      const schoolId = Number(target.school_id);

      const { name, role, status } = req.body;
      const before = { name: target.name, role: target.role, status: target.status };
      const updates = [];
      const params = [];

      if (name != null && name.trim()) { updates.push('name = ?'); params.push(name.trim()); }

      const isSelf = Number(actorId) === targetId;

      if (role != null && (role === 'admin' || role === 'teacher') && role !== target.role) {
        if (isSelf) return res.status(400).json({ error: '不能修改自己的角色' });
        // 降级最后一个 admin 前校验
        if (target.role === 'admin') {
          const cnt = await adapter.one(
            "SELECT COUNT(*) AS c FROM teachers WHERE school_id = ? AND role='admin' AND status='active'",
            [schoolId]
          );
          if (Number(cnt.c) <= 1) return res.status(409).json({ error: '学校至少需保留一名启用状态的管理员' });
        }
        updates.push('role = ?'); params.push(role);
      }

      if (status != null && (status === 'active' || status === 'disabled') && status !== target.status) {
        if (isSelf) return res.status(400).json({ error: '不能修改自己的账号状态' });
        if (status === 'disabled' && target.role === 'admin') {
          const cnt = await adapter.one(
            "SELECT COUNT(*) AS c FROM teachers WHERE school_id = ? AND role='admin' AND status='active'",
            [schoolId]
          );
          if (Number(cnt.c) <= 1) return res.status(409).json({ error: '学校至少需保留一名启用状态的管理员' });
        }
        updates.push('status = ?'); params.push(status);
      }

      if (updates.length === 0) return res.status(400).json({ error: '没有需要更新的字段' });

      await adapter.run(`UPDATE teachers SET ${updates.join(', ')} WHERE id = ?`, [...params, targetId]);

      const afterRow = await adapter.one('SELECT name, role, status FROM teachers WHERE id = ?', [targetId]);
      await writeAudit(adapter, {
        schoolId, actorId, action: 'teacher.update', entity: 'teacher', entityId: targetId,
        before, after: { name: afterRow.name, role: afterRow.role, status: afterRow.status },
      });

      res.json({ success: true, teacher: { id: targetId, ...afterRow } });
    } catch (err) {
      console.error('[admin] patch teacher error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A2 重置密码 ────────────────────────────────────────────────
  router.post('/teachers/:id/reset-password', async (req, res) => {
    try {
      const actorId = req.teacherId;
      const targetId = Number(req.params.id);
      const target = await getScopedTeacher(req, targetId);
      if (!target) return res.status(404).json({ error: '教师不存在或无权管理' });
      const schoolId = Number(target.school_id);

      let { password } = req.body || {};
      const generate = !password || req.body?.generate === true;
      if (generate) password = generatePassword();
      if (String(password).length < 8) return res.status(400).json({ error: '密码至少 8 位' });

      const { salt, hash } = scryptHash(password);
      const existing = await adapter.one('SELECT id FROM credentials WHERE teacher_id = ?', [targetId]);
      if (existing) {
        await adapter.run(
          'UPDATE credentials SET salt = ?, password_hash = ?, algorithm = ? WHERE teacher_id = ?',
          [salt, hash, 'scrypt', targetId]
        );
      } else {
        await adapter.run(
          'INSERT INTO credentials (teacher_id, salt, password_hash, algorithm) VALUES (?, ?, ?, ?)',
          [targetId, salt, hash, 'scrypt']
        );
      }

      await writeAudit(adapter, {
        schoolId, actorId, action: 'teacher.reset_password', entity: 'teacher', entityId: targetId,
        after: { generated: generate },
      });

      res.json({ success: true, password: generate ? password : undefined, generated: generate });
    } catch (err) {
      console.error('[admin] reset password error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── A2 强制下线（吊销 refresh_tokens）──────────────────────────
  router.post('/teachers/:id/revoke-sessions', async (req, res) => {
    try {
      const actorId = req.teacherId;
      const targetId = Number(req.params.id);
      const target = await getScopedTeacher(req, targetId);
      if (!target) return res.status(404).json({ error: '教师不存在或无权管理' });
      const schoolId = Number(target.school_id);

      const result = await adapter.run(
        'UPDATE refresh_tokens SET revoked = 1 WHERE teacher_id = ? AND revoked = 0',
        [targetId]
      );
      await writeAudit(adapter, {
        schoolId, actorId, action: 'teacher.revoke_sessions', entity: 'teacher', entityId: targetId,
        after: { revoked: result.rowsAffected },
      });
      res.json({ success: true, revoked: result.rowsAffected });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── A8 审计日志（扩展筛选）─────────────────────────────────────
  router.get('/audit', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const { entity, entityId, actorId, from, to } = req.query;
      const limit = Math.min(parseInt(req.query.limit || '100', 10), 500);

      const where = ['a.school_id = ?'];
      const params = [schoolId];
      if (entity) { where.push('a.entity = ?'); params.push(entity); }
      if (entityId) { where.push('a.entity_id = ?'); params.push(Number(entityId)); }
      if (actorId) { where.push('a.actor_id = ?'); params.push(Number(actorId)); }
      if (from) { where.push('a.created_at >= ?'); params.push(from); }
      if (to) { where.push('a.created_at <= ?'); params.push(to); }

      const logs = await adapter.all(
        `SELECT a.*, t.name AS actor_name, t.employee_no AS actor_no
         FROM audit_logs a LEFT JOIN teachers t ON t.id = a.actor_id
         WHERE ${where.join(' AND ')}
         ORDER BY a.created_at DESC LIMIT ?`,
        [...params, limit]
      );
      res.json({ success: true, limit, logs });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── A8 审计导出 CSV ────────────────────────────────────────────
  router.get('/audit/export.csv', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const { entity, entityId, actorId, from, to } = req.query;
      const limit = Math.min(parseInt(req.query.limit || '5000', 10), 5000);

      const where = ['a.school_id = ?'];
      const params = [schoolId];
      if (entity) { where.push('a.entity = ?'); params.push(entity); }
      if (entityId) { where.push('a.entity_id = ?'); params.push(Number(entityId)); }
      if (actorId) { where.push('a.actor_id = ?'); params.push(Number(actorId)); }
      if (from) { where.push('a.created_at >= ?'); params.push(from); }
      if (to) { where.push('a.created_at <= ?'); params.push(to); }

      const logs = await adapter.all(
        `SELECT a.created_at, a.action, a.entity, a.entity_id, a.before, a.after,
                t.name AS actor_name, t.employee_no AS actor_no
         FROM audit_logs a LEFT JOIN teachers t ON t.id = a.actor_id
         WHERE ${where.join(' AND ')}
         ORDER BY a.created_at DESC LIMIT ?`,
        [...params, limit]
      );

      const esc = (v) => {
        if (v == null) return '';
        const s = String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = '时间,操作人工号,操作人,动作,实体,实体ID,变更前,变更后';
      const lines = logs.map((l) => [
        l.created_at, l.actor_no, l.actor_name, l.action, l.entity, l.entity_id, l.before, l.after,
      ].map(esc).join(','));
      const csv = '\uFEFF' + [header, ...lines].join('\n'); // BOM 便于 Excel 识别 UTF-8

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="audit-${utcStamp().replace(/[: ]/g, '-')}.csv"`);
      res.send(csv);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createAdminRouter, generatePassword };
