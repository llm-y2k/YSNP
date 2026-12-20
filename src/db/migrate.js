/**
 * migrate.js — 幂等执行数据库迁移（支持 sqlite / postgresql）
 */
const fs = require('fs');
const path = require('path');

const MIGRATION_DIR = path.join(__dirname, 'migrations');

function splitStatements(sql) {
  const stmts = [];
  let buf = '';
  let inSingle = false;
  let inLineComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        buf += ch;
      }
      continue;
    }
    if (!inSingle && ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "'" && !inSingle) {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === "'" && inSingle) {
      if (next === "'") {
        buf += "''";
        i++;
        continue;
      }
      inSingle = false;
      buf += ch;
      continue;
    }
    if (ch === ';' && !inSingle) {
      if (buf.trim()) stmts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) stmts.push(buf.trim());
  return stmts;
}

async function migrate(adapter) {
  const dialect = adapter.dialect;
  const dir = path.join(MIGRATION_DIR, dialect);

  if (!fs.existsSync(dir)) {
    throw new Error(`迁移目录不存在: ${dir}`);
  }

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

  // 确保 schema_migrations 存在
  if (dialect === 'sqlite') {
    await adapter.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } else if (dialect === 'postgresql') {
    await adapter.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  }

  const appliedRows = await adapter.all('SELECT version FROM schema_migrations');
  const applied = new Set(appliedRows.map((r) => Number(r.version)));

  for (const file of files) {
    const m = file.match(/^(\d+)_/);
    if (!m) continue;
    const version = Number(m[1]);
    if (applied.has(version)) continue;

    const sql = fs.readFileSync(path.join(dir, file), 'utf8');

    if (dialect === 'sqlite') {
      await adapter.driver.db.exec(sql);
    } else {
      const stmts = splitStatements(sql);
      for (const stmt of stmts) {
        if (/^\s*--/.test(stmt)) continue;
        try {
          await adapter.run(stmt);
        } catch (e) {
          // 某些语句在已有 schema 上可能失败（如重复创建索引），幂等则忽略
          if (e.message && /already exists/i.test(e.message)) continue;
          throw e;
        }
      }
    }

    // 落版本记录（幂等：SQL 里若已有自登记也不会冲突）
    const stampSql = dialect === 'sqlite'
      ? 'INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)'
      : 'INSERT INTO schema_migrations (version) VALUES (?) ON CONFLICT (version) DO NOTHING';
    await adapter.run(stampSql, [version], { skipReturning: true });

    console.log(`[migrate] ${dialect} 版本 ${version} 已应用 (${file})`);
  }

  console.log(`[migrate] ${dialect} 迁移完成`);
}

module.exports = { migrate, splitStatements };
