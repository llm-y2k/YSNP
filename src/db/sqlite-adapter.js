/**
 * SqliteDriver — 使用 Node.js 原生 node:sqlite (Node v22.5+) 或兼容降级到内存/基本封装
 * 统一使用 WAL 模式，高并发读写更平滑。
 */
const fs = require('fs');
const path = require('path');

let DatabaseSync;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch (e) {
  // node:sqlite not found or not loaded
}

class SqliteDriver {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
  }

  static async create(dbPath) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (!DatabaseSync) {
      throw new Error("当前 Node 环境缺少 `node:sqlite`（DatabaseSync），请使用 Node v22.5+ 或配置 MySQL 驱动。");
    }

    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");

    const driver = new SqliteDriver(dbPath);
    driver.db = db;
    return driver;
  }

  async query(sql, params = []) {
    try {
      const stmt = this.db.prepare(sql);
      return stmt.all(...params);
    } catch (err) {
      console.error(`[SQLite Error] Query failed: ${sql}`, params, err);
      throw err;
    }
  }

  async execute(sql, params = [], opts = {}) {
    // opts 参数与 PgDriver 接口对齐；SQLite 天然通过 lastInsertRowid 拿主键，无需 RETURNING
    try {
      const stmt = this.db.prepare(sql);
      const res = stmt.run(...params);
      return {
        rowsAffected: res.changes || 0,
        lastId: res.lastInsertRowid != null ? Number(res.lastInsertRowid) : 0
      };
    } catch (err) {
      console.error(`[SQLite Error] Execute failed: ${sql}`, params, err);
      throw err;
    }
  }

  async lastInsertId() {
    const row = this.db.prepare("SELECT last_insert_rowid() as id").get();
    return row ? row.id : 0;
  }

  async transaction(fn, adapterInstance) {
    this.db.exec("BEGIN TRANSACTION;");
    // SQLite 单连接，事务内直接用原 adapter 即可；为保持与 PG 接口一致，传入 adapterInstance
    try {
      const result = await fn(adapterInstance);
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }
}

module.exports = { SqliteDriver };
