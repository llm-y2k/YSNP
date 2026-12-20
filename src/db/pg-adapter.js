/**
 * PgDriver — PostgreSQL 驱动（使用 pg 包）
 * 与 SqliteDriver 接口一致：query / execute / transaction
 *
 * 环境变量：
 *   PG_HOST, PG_PORT(5432), PG_USER, PG_PASSWORD, PG_DATABASE
 */
const { Pool } = require('pg');

class PgDriver {
  constructor(pool) {
    this.pool = pool;
    this.dialect = 'postgresql';
  }

  static async create() {
    const config = {
      host: process.env.PG_HOST || 'localhost',
      port: parseInt(process.env.PG_PORT || '5432', 10),
      user: process.env.PG_USER || 'postgres',
      password: process.env.PG_PASSWORD || 'postgres',
      database: process.env.PG_DATABASE || 'ysnp',
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    };

    const pool = new Pool(config);
    // 测试连接
    const client = await pool.connect();
    client.release();

    return new PgDriver(pool);
  }

  async query(sql, params = []) {
    try {
      const client = await this.pool.connect();
      try {
        const result = await client.query(sql, params);
        return result.rows;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error(`[PostgreSQL Error] Query failed: ${sql}`, params, err);
      throw err;
    }
  }

  async execute(sql, params = [], opts = {}) {
    try {
      const client = await this.pool.connect();
      try {
        // INSERT 语句默认追加 RETURNING id 以获取 lastId；无 id 列的表（复合主键/业务主键）传 opts.skipReturning=true 跳过
        let execSql = sql;
        const isInsert = /^\s*INSERT\s/i.test(sql);
        if (isInsert && !opts.skipReturning && !/RETURNING/i.test(sql)) {
          execSql = sql.replace(/;\s*$/, '') + ' RETURNING id';
        }
        const result = await client.query(execSql, params);
        return {
          rowsAffected: result.rowCount || 0,
          lastId: result.rows && result.rows[0] ? Number(result.rows[0].id ?? 0) : 0
        };
      } finally {
        client.release();
      }
    } catch (err) {
      console.error(`[PostgreSQL Error] Execute failed: ${sql}`, params, err);
      throw err;
    }
  }

  async lastInsertId() {
    const client = await this.pool.connect();
    try {
      const result = await client.query('SELECT last_value AS id FROM pg_sequences WHERE sequencename = (SELECT sequencename FROM pg_sequences ORDER BY modification IS NOT NULL DESC LIMIT 1)');
      return result.rows[0] ? Number(result.rows[0].id) : 0;
    } catch {
      return 0;
    } finally {
      client.release();
    }
  }

  async transaction(fn, adapterInstance) {
    const client = await this.pool.connect();
    // 创建事务作用域适配器，所有查询绑定到同一个 client
    const txAdapter = {
      dialect: 'postgresql',
      _client: client,
      async query(sql, params = []) {
        let idx = 0;
        const s = sql.replace(/\?/g, () => `$${++idx}`);
        const result = await client.query(s, params);
        return result.rows;
      },
      async one(sql, params = []) {
        const rows = await this.query(sql, params);
        return rows[0] ?? null;
      },
      async all(sql, params = []) {
        return this.query(sql, params);
      },
      async run(sql, params = [], opts = {}) {
        let idx = 0;
        let s = sql.replace(/\?/g, () => `$${++idx}`);
        const isInsert = /^\s*INSERT\s/i.test(sql);
        if (isInsert && !opts.skipReturning && !/RETURNING/i.test(sql)) {
          s = s.replace(/;\s*$/, '') + ' RETURNING id';
        }
        const result = await client.query(s, params);
        return {
          rowsAffected: result.rowCount || 0,
          lastId: result.rows && result.rows[0] ? Number(result.rows[0].id ?? 0) : 0,
        };
      },
      async transaction(innerFn) {
        // 嵌套事务使用 SAVEPOINT
        const sp = `sp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await client.query(`SAVEPOINT ${sp}`);
        try {
          const r = await innerFn(txAdapter);
          await client.query(`RELEASE SAVEPOINT ${sp}`);
          return r;
        } catch (e) {
          await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          throw e;
        }
      },
    };
    try {
      await client.query('BEGIN;');
      const result = await fn(txAdapter);
      await client.query('COMMIT;');
      return result;
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = { PgDriver };
