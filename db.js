'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Adaptador unificado de base de datos para Recurrente Mobile API:
 *  - Si existe process.env.DATABASE_URL -> usa PostgreSQL (Neon, Supabase, Render, etc.)
 *    con almacenamiento 100% persistente en la nube.
 *  - Si NO existe DATABASE_URL -> usa SQLite local (node:sqlite) para desarrollo y pruebas.
 *
 * Todas las consultas reciben placeholders estilo `?` y el adaptador los convierte
 * automáticamente a `$1, $2, ...` cuando corre sobre PostgreSQL.
 */
function toPgParams(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

async function createDatabase({ dbPath } = {}) {
  const databaseUrl = String(process.env.DATABASE_URL || '').trim();

  /* ==================== MODO 1: PostgreSQL persistente (Nube) ==================== */
  if (databaseUrl) {
    const { Pool } = require('pg');
    const isLocalHost = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(databaseUrl);
    const pool = new Pool({
      connectionString: databaseUrl,
      ssl: isLocalHost ? false : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000
    });

    // Verificar conexión al arrancar
    await pool.query('SELECT 1');

    const initSchemaSQL = `
      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL CHECK (char_length(trim(name)) >= 2),
        email         TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token      TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        id            TEXT PRIMARY KEY,
        user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name          TEXT NOT NULL CHECK (char_length(trim(name)) >= 2),
        category      TEXT NOT NULL DEFAULT 'Otros',
        amount        DOUBLE PRECISION NOT NULL CHECK (amount > 0),
        currency      TEXT NOT NULL DEFAULT 'MXN' CHECK (currency IN ('MXN','USD','EUR')),
        billing_cycle TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('weekly','monthly','quarterly','yearly')),
        next_payment  TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
        notes         TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS payments (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subscription_id TEXT REFERENCES subscriptions(id) ON DELETE CASCADE,
        sub_name        TEXT NOT NULL,
        category        TEXT NOT NULL DEFAULT 'Otros',
        amount          DOUBLE PRECISION NOT NULL CHECK (amount >= 0),
        currency        TEXT NOT NULL DEFAULT 'MXN' CHECK (currency IN ('MXN','USD','EUR')),
        paid_at         TEXT NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_settings (
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key        TEXT NOT NULL,
        value      TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, key)
      );

      CREATE TABLE IF NOT EXISTS exchange_rates (
        base       TEXT PRIMARY KEY,
        rates_json TEXT NOT NULL,
        source     TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
      CREATE INDEX IF NOT EXISTS idx_subs_user_next ON subscriptions (user_id, next_payment);
      CREATE INDEX IF NOT EXISTS idx_pays_user_date ON payments (user_id, paid_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pays_sub ON payments (subscription_id);
    `;

    await pool.query(initSchemaSQL);

    function wrapClient(client) {
      return {
        async get(sql, params = []) {
          const res = await client.query(toPgParams(sql), params);
          return res.rows[0] || null;
        },
        async all(sql, params = []) {
          const res = await client.query(toPgParams(sql), params);
          return res.rows;
        },
        async run(sql, params = []) {
          const res = await client.query(toPgParams(sql), params);
          return { changes: res.rowCount || 0 };
        }
      };
    }

    return {
      engine: 'postgresql',
      label: 'PostgreSQL (Persistente en nube)',
      location: 'DATABASE_URL',
      ...wrapClient(pool),
      async transaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(wrapClient(client));
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      }
    };
  }

  /* ==================== MODO 2: SQLite local (Desarrollo / Pruebas) ==================== */
  const { DatabaseSync } = require('node:sqlite');
  const resolvedPath = dbPath || path.join(__dirname, 'data', 'recurrente-mobile.db');
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const sqlite = new DatabaseSync(resolvedPath);
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec('PRAGMA journal_mode = WAL;');

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL CHECK (length(trim(name)) >= 2),
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id            TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name          TEXT NOT NULL CHECK (length(trim(name)) >= 2),
      category      TEXT NOT NULL DEFAULT 'Otros',
      amount        REAL NOT NULL CHECK (amount > 0),
      currency      TEXT NOT NULL DEFAULT 'MXN' CHECK (currency IN ('MXN','USD','EUR')),
      billing_cycle TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('weekly','monthly','quarterly','yearly')),
      next_payment  TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
      notes         TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS payments (
      id              TEXT PRIMARY KEY,
      user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subscription_id TEXT REFERENCES subscriptions(id) ON DELETE CASCADE,
      sub_name        TEXT NOT NULL,
      category        TEXT NOT NULL DEFAULT 'Otros',
      amount          REAL NOT NULL CHECK (amount >= 0),
      currency        TEXT NOT NULL DEFAULT 'MXN' CHECK (currency IN ('MXN','USD','EUR')),
      paid_at         TEXT NOT NULL,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key        TEXT NOT NULL,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS exchange_rates (
      base       TEXT PRIMARY KEY,
      rates_json TEXT NOT NULL,
      source     TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
    CREATE INDEX IF NOT EXISTS idx_subs_user_next ON subscriptions (user_id, next_payment);
    CREATE INDEX IF NOT EXISTS idx_pays_user_date ON payments (user_id, paid_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pays_sub ON payments (subscription_id);
  `);

  const ops = {
    async get(sql, params = []) {
      const row = sqlite.prepare(sql).get(...params);
      return row || null;
    },
    async all(sql, params = []) {
      return sqlite.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: Number(info.changes || 0) };
    }
  };

  return {
    engine: 'sqlite',
    label: 'SQLite local (sin DATABASE_URL)',
    location: resolvedPath,
    ...ops,
    async transaction(fn) {
      sqlite.exec('BEGIN');
      try {
        const result = await fn(ops);
        sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async close() {
      sqlite.close();
    }
  };
}

module.exports = { createDatabase, toPgParams };
