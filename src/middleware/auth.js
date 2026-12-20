/**
 * auth-service.js — 认证、密码校验与 JWT/Token 管理
 */
const crypto = require('crypto');
const { scryptHash } = require('../db/seed');

// 内联一个纯同步的校验 hash（与 seed 中完全一致的参数）
function verifyPassword(password, saltBuf, storedHashBuf) {
  const computed = require('crypto').scryptSync(password, saltBuf, 64, { N: 16384, r: 8, p: 1 });
  return computed.length === storedHashBuf.length && require('crypto').timingSafeEqual(computed, storedHashBuf);
}

// JWT 密钥必须从环境变量注入，避免重启后全量 token 失效
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[auth] 致命错误：未设置 JWT_SECRET 环境变量。请设置后重启（建议 32 字节随机 hex）。');
  process.exit(1);
}

function base64UrlEncode(str) {
  return Buffer.from(str).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
}

function signJwt(payload, expiresInSeconds = 1800) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const p = { ...payload, exp };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(p));
  const data = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(data)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  return `${data}.${signature}`;
}

function verifyJwt(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, signature] = parts;
    const data = `${encodedHeader}.${encodedPayload}`;
    const expectedSig = crypto
      .createHmac('sha256', JWT_SECRET)
      .update(data)
      .digest('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    if (signature !== expectedSig) return null;
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      return null; // 过期
    }
    return payload;
  } catch (e) {
    return null;
  }
}

async function authenticateTeacher(adapter, schoolCode, employeeNo, password) {
  const school = await adapter.one('SELECT id FROM schools WHERE code = ?', [schoolCode]);
  if (!school) return null;

  const teacher = await adapter.one(
    'SELECT * FROM teachers WHERE school_id = ? AND employee_no = ?',
    [school.id, employeeNo]
  );
  if (!teacher) return null;

  const cred = await adapter.one('SELECT * FROM credentials WHERE teacher_id = ?', [teacher.id]);
  if (!cred) return null;

  // salt 和 password_hash 可能是 Uint8Array 或 pg Buffer
  const salt = Buffer.isBuffer(cred.salt) ? cred.salt : Buffer.from(cred.salt);
  const storedHash = Buffer.isBuffer(cred.password_hash) ? cred.password_hash : Buffer.from(cred.password_hash);

  if (!verifyPassword(password, salt, storedHash)) {
    return null;
  }

  return teacher;
}

// 管理员权限守卫：挂在 /api/admin/* 之前
function requireAdmin(req, res, next) {
  if (req.teacherRole !== 'admin') {
    return res.status(403).json({ error: '需要管理员权限' });
  }
  next();
}

// 平台管理员守卫：跨校的学校管理接口（校级管理员只能管本校）
function requirePlatformAdmin(req, res, next) {
  if (req.teacherRole !== 'admin' || !req.platformAdmin) {
    return res.status(403).json({ error: '需要平台管理员权限（可跨校管理学校）' });
  }
  next();
}

module.exports = { signJwt, verifyJwt, authenticateTeacher, requireAdmin, requirePlatformAdmin };
