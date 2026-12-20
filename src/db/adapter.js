/**
 * DbAdapter — 统一数据库抽象层（支持 SQLite 与 PostgreSQL）
 * 自动根据方言将 SQL 占位符 `?` 转换为 `$1,$2,...`
 */
const path = require('path');

class DbAdapter {
  constructor(driver, dialect) {
    this.driver = driver;
    this.dialect = dialect; // 'sqlite' | 'postgresql'
  }

  _transform(sql, params) {
    if (this.dialect !== 'postgresql') return { sql, params };
    let idx = 0;
    const sqlOut = sql.replace(/\?/g, () => `$${++idx}`);
    return { sql: sqlOut, params };
  }

  async query(sql, params = []) {
    const { sql: s, params: p } = this._transform(sql, params);
    return this.driver.query(s, p);
  }

  async one(sql, params = []) {
    const rows = await this.query(sql, params);
    return rows[0] ?? null;
  }

  async all(sql, params = []) {
    return this.query(sql, params);
  }

  async run(sql, params = [], opts = {}) {
    const { sql: s, params: p } = this._transform(sql, params);
    return this.driver.execute(s, p, opts);
  }

  async transaction(fn) {
    return this.driver.transaction(fn, this);
  }
}

async function createAdapter() {
  const driverType = process.env.DB_DRIVER || 'sqlite';

  if (driverType === 'postgres' || driverType === 'postgresql') {
    const { PgDriver } = require('./pg-adapter');
    const driver = await PgDriver.create();
    return new DbAdapter(driver, 'postgresql');
  }

  const { SqliteDriver } = require('./sqlite-adapter');
  const dbPath = process.env.SQLITE_PATH || path.join(process.cwd(), 'data', 'ysnp.db');
  const driver = await SqliteDriver.create(dbPath);
  return new DbAdapter(driver, 'sqlite');
}

module.exports = { DbAdapter, createAdapter };
