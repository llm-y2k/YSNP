/**
 * routes/auth.js — 登录、获取当前用户接口
 */
const express = require('express');
const { authenticateTeacher, signJwt, verifyJwt } = require('../middleware/auth');

function createAuthRouter(adapter) {
  const router = express.Router();

  // 登录
  router.post('/login', async (req, res) => {
    try {
      const { schoolCode, employeeNo, password } = req.body;
      if (!schoolCode || !employeeNo || !password) {
        return res.status(400).json({ error: '请填写学校代码、工号与密码' });
      }

      const teacher = await authenticateTeacher(adapter, schoolCode, employeeNo, password);
      if (!teacher) {
        return res.status(401).json({ error: '学校代码、工号或密码错误' });
      }
      if (teacher.status === 'disabled') {
        return res.status(403).json({ error: '账号已被禁用，请联系管理员' });
      }

      const school = await adapter.one('SELECT code, name, status FROM schools WHERE id = ?', [teacher.school_id]);
      if (school && school.status === 'disabled') {
        return res.status(403).json({ error: '所属学校已停用，请联系平台管理员' });
      }

      // 记录最近登录时间（失败不阻断登录）；格式与 datetime('now') 一致便于跨方言比较
      try {
        await adapter.run('UPDATE teachers SET last_login_at = ? WHERE id = ?', [
          new Date().toISOString().slice(0, 19).replace('T', ' '),
          teacher.id,
        ]);
      } catch { /* 忽略 */ }

      const platformAdmin = Number(teacher.is_platform_admin) === 1;
      const token = signJwt({
        teacherId: teacher.id,
        schoolId: teacher.school_id,
        role: teacher.role,
        name: teacher.name,
        platformAdmin,
      }, 7200); // 2小时

      res.json({
        success: true,
        token,
        teacher: {
          id: teacher.id,
          name: teacher.name,
          employeeNo: teacher.employee_no,
          role: teacher.role,
          platformAdmin,
          schoolId: teacher.school_id,
          schoolCode: school.code,
          schoolName: school.name,
        }
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: '服务器内部错误' });
    }
  });

  // 获取当前用户
  router.get('/me', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: '未提供认证 Token' });
    }
    const token = authHeader.split(' ')[1];
    const payload = verifyJwt(token);
    if (!payload) {
      return res.status(401).json({ error: 'Token 无效或已过期' });
    }

    try {
      const teacher = await adapter.one('SELECT * FROM teachers WHERE id = ?', [payload.teacherId]);
      if (!teacher) return res.status(404).json({ error: '教师不存在' });
      const school = await adapter.one('SELECT code, name FROM schools WHERE id = ?', [teacher.school_id]);

      res.json({
        success: true,
        teacher: {
          id: teacher.id,
          name: teacher.name,
          employeeNo: teacher.employee_no,
          role: teacher.role,
          platformAdmin: Number(teacher.is_platform_admin) === 1,
          schoolId: teacher.school_id,
          schoolCode: school.code,
          schoolName: school.name,
        }
      });
    } catch (err) {
      res.status(500).json({ error: '服务器内部错误' });
    }
  });

  return router;
}

module.exports = { createAuthRouter };
