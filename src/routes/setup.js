/**
 * routes/setup.js — 首启引导（bootstrap）
 * 仅当库内还没有平台管理员时开放：一次性创建首个学校与首个平台管理员，并直接签发登录令牌。
 * 引导不落任何演示学校或演示教师；一旦存在平台管理员，接口即永久关闭。
 * 可选 SETUP_TOKEN：设置后完成引导必须携带同一令牌，用于公网可达部署的抢注防护。
 */
const express = require('express');
const crypto = require('crypto');
const { scryptHash } = require('../db/seed');
const { signJwt } = require('../middleware/auth');

// 与 admin.js 保持一致的学校代码与口令策略
const SCHOOL_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;
const MIN_PASSWORD_LEN = 8;

function utcStamp(d = new Date()) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function createSetupRouter(adapter) {
  const router = express.Router();

  // 单进程内的并发闸门：inFlight 同步置位，避免两个请求同时通过「尚未初始化」判定后重复建号；
  // 跨进程的兜底是 schools.code 与 teachers(school_id, employee_no) 的唯一约束。
  let inFlight = false;

  const findPlatformAdmin = () =>
    adapter.one("SELECT id FROM teachers WHERE role = 'admin' AND is_platform_admin = 1 LIMIT 1");

  router.get('/status', async (req, res) => {
    try {
      const open = !(await findPlatformAdmin());
      res.json({ needsSetup: open, tokenRequired: open && !!process.env.SETUP_TOKEN });
    } catch (err) {
      console.error('[setup] status error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/bootstrap', async (req, res) => {
    if (inFlight) return res.status(409).json({ error: '初始化正在进行中，请勿重复提交' });
    inFlight = true;
    try {
      if (await findPlatformAdmin()) {
        return res.status(403).json({ error: '系统已完成初始化，引导入口已关闭' });
      }

      const expected = process.env.SETUP_TOKEN;
      if (expected) {
        const got = String(req.body?.setupToken || '');
        const a = Buffer.from(got);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          return res.status(403).json({ error: 'SETUP_TOKEN 校验失败' });
        }
      }

      const code = String(req.body?.schoolCode || '').trim().toUpperCase();
      const schoolName = String(req.body?.schoolName || '').trim();
      const employeeNo = String(req.body?.employeeNo || '').trim();
      const adminName = String(req.body?.adminName || '').trim();
      const password = String(req.body?.password || '');

      if (!SCHOOL_CODE_RE.test(code)) {
        return res.status(400).json({ error: '学校代码需为 2-32 位大写字母、数字、下划线或短横，且以字母或数字开头' });
      }
      if (!schoolName) return res.status(400).json({ error: '请填写学校名称' });
      if (!employeeNo) return res.status(400).json({ error: '请填写管理员工号' });
      if (!adminName) return res.status(400).json({ error: '请填写管理员姓名' });
      if (password.length < MIN_PASSWORD_LEN) {
        return res.status(400).json({ error: `密码至少 ${MIN_PASSWORD_LEN} 位` });
      }
      if (password === employeeNo || password === code) {
        return res.status(400).json({ error: '密码不得与工号或学校代码相同' });
      }

      const dupSchool = await adapter.one('SELECT id FROM schools WHERE code = ?', [code]);
      if (dupSchool) return res.status(409).json({ error: '该学校代码已存在' });
      const dupTeacher = await adapter.one(
        'SELECT t.id FROM teachers t JOIN schools s ON s.id = t.school_id WHERE s.code = ? AND t.employee_no = ?',
        [code, employeeNo]
      );
      if (dupTeacher) return res.status(409).json({ error: '该工号在此学校已存在' });

      // 口令散列放在事务外计算，缩短写事务持有时间
      const { salt, hash } = scryptHash(password);
      const stamp = utcStamp();

      const created = await adapter.transaction(async (tx) => {
        const schoolRes = await tx.run(
          "INSERT INTO schools (code, name, status, created_at) VALUES (?, ?, 'active', ?)",
          [code, schoolName, stamp]
        );
        const schoolId = schoolRes.lastId;

        const teacherRes = await tx.run(
          `INSERT INTO teachers (school_id, employee_no, name, role, status, is_platform_admin, created_at, last_login_at)
           VALUES (?, ?, ?, 'admin', 'active', 1, ?, ?)`,
          [schoolId, employeeNo, adminName, stamp, stamp]
        );
        const teacherId = teacherRes.lastId;

        await tx.run(
          'INSERT INTO credentials (teacher_id, salt, password_hash, algorithm) VALUES (?, ?, ?, ?)',
          [teacherId, salt, hash, 'scrypt']
        );

        await tx.run(
          `INSERT INTO audit_logs (school_id, actor_id, action, entity, entity_id, after)
           VALUES (?, ?, 'setup.bootstrap', 'teacher', ?, ?)`,
          [schoolId, teacherId, teacherId,
           JSON.stringify({ school_code: code, school_name: schoolName, employee_no: employeeNo, name: adminName, role: 'admin', is_platform_admin: 1 })]
        );

        return { schoolId, teacherId };
      });

      const platformAdmin = true;
      const token = signJwt({
        teacherId: created.teacherId,
        schoolId: created.schoolId,
        role: 'admin',
        name: adminName,
        platformAdmin,
      }, 7200);

      console.log(`[setup] 首启引导完成：学校 ${code}，平台管理员 ${employeeNo}`);

      res.status(201).json({
        success: true,
        token,
        teacher: {
          id: created.teacherId,
          name: adminName,
          employeeNo,
          role: 'admin',
          platformAdmin,
          schoolId: created.schoolId,
          schoolCode: code,
          schoolName,
        },
      });
    } catch (err) {
      console.error('[setup] bootstrap error:', err);
      res.status(500).json({ error: err.message });
    } finally {
      inFlight = false;
    }
  });

  return router;
}

module.exports = { createSetupRouter };
