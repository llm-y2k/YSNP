/**
 * seed.js — 凭据种子逻辑（无人值守引导路径）
 * 仅在设置了 SEED_ADMIN_PASSWORD 时生效，为缺失凭据的学校与教师生成 scrypt 凭据。
 * 已有凭据不会被覆盖（幂等）。未设置该变量时不落任何演示数据，
 * 首个学校与平台管理员改由 /setup 首启引导界面创建。
 */
const crypto = require('crypto');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 };

/**
 * 使用 scrypt 生成 salt + hash
 * @param {string} password
 * @returns {{ salt: Buffer, hash: Buffer }}
 */
function scryptHash(password, salt) {
  if (!salt) salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, SCRYPT_PARAMS);
  return { salt, hash };
}

// 初始学校清单（幂等，按 code 判重）。新学校的首个管理员由平台管理员在后台「学校管理」中创建。
const SEED_SCHOOLS = [
  { code: 'DEMO', name: '演示学校' },
  { code: 'YANGTZE', name: '长江大学' },
];

async function seedSchools(adapter) {
  for (const s of SEED_SCHOOLS) {
    const existing = await adapter.one('SELECT id FROM schools WHERE code = ?', [s.code]);
    if (!existing) {
      await adapter.run('INSERT INTO schools (code, name) VALUES (?, ?)', [s.code, s.name]);
      console.log(`[seed] 创建学校 ${s.code} (${s.name})`);
    }
  }
  const demo = await adapter.one("SELECT id FROM schools WHERE code = 'DEMO'");
  return demo ? demo.id : null;
}

async function seedCredentials(adapter, adminPassword) {
  const defaultPassword = adminPassword || process.env.SEED_ADMIN_PASSWORD;

  // 未提供口令时不落任何演示学校与演示账号：空库交由 /setup 首启引导创建真实的学校与平台管理员。
  // 已完成初始化的库同样安全跳过，重启不依赖该变量。
  if (!defaultPassword) {
    const bootstrapped = await adapter.one(
      "SELECT id FROM teachers WHERE role = 'admin' AND is_platform_admin = 1 LIMIT 1"
    );
    if (!bootstrapped) {
      console.warn('[seed] 未设置 SEED_ADMIN_PASSWORD，跳过种子数据；请打开 /setup 完成首启引导（创建首个学校与平台管理员）。');
    }
    return;
  }

  const schoolId = await seedSchools(adapter);
  if (!schoolId) return;

  // 管理员教师
  const admin = await adapter.one(
    'SELECT * FROM teachers WHERE school_id = ? AND employee_no = ? AND role = ?',
    [schoolId, 'ADMIN001', 'admin']
  );

  // 普通教师
  const teacher = await adapter.one(
    'SELECT * FROM teachers WHERE school_id = ? AND employee_no = ? AND role = ?',
    [schoolId, 'T001', 'teacher']
  );

  if (admin && teacher) return;

  if (!admin) {
    await adapter.run(
      "INSERT INTO teachers (school_id, employee_no, name, role, is_platform_admin) VALUES (?, 'ADMIN001', '系统管理员', 'admin', 1)",
      [schoolId]
    );
    const t = await adapter.one(
      'SELECT id FROM teachers WHERE school_id = ? AND employee_no = ?',
      [schoolId, 'ADMIN001']
    );
    const { salt, hash } = scryptHash(defaultPassword);
    await adapter.run(
      'INSERT INTO credentials (teacher_id, salt, password_hash, algorithm) VALUES (?, ?, ?, ?)',
      [t.id, salt, hash, 'scrypt']
    );
    console.log(`[seed] 创建管理员凭据 ADMIN001`);
  }

  // 普通教师
  if (!teacher) {
    await adapter.run(
      "INSERT INTO teachers (school_id, employee_no, name, role) VALUES (?, 'T001', '王老师', 'teacher')",
      [schoolId]
    );
    const t = await adapter.one(
      'SELECT id FROM teachers WHERE school_id = ? AND employee_no = ?',
      [schoolId, 'T001']
    );
    const { salt, hash } = scryptHash(defaultPassword);
    await adapter.run(
      'INSERT INTO credentials (teacher_id, salt, password_hash, algorithm) VALUES (?, ?, ?, ?)',
      [t.id, salt, hash, 'scrypt']
    );
    console.log(`[seed] 创建教师凭据 T001`);
  }
}

module.exports = { seedCredentials, scryptHash };
