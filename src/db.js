'use strict';
/**
 * Tiny DB adapter: Postgres when DATABASE_URL is set, otherwise local SQLite.
 * All SQL is written Postgres-style ($1, $2 ...) and rewritten for SQLite.
 * All money is stored as integer paise to avoid floating point errors.
 */
const path = require('path');
const fs = require('fs');

const DATABASE_URL = process.env.DATABASE_URL || '';
const isPg = !!DATABASE_URL;

let pgPool = null;
let sqlite = null;

function toSqlite(sql) {
  // $1 -> ?   (params are passed positionally in the same order)
  return sql.replace(/\$(\d+)/g, '?');
}

async function query(sql, params = []) {
  if (isPg) {
    const res = await pgPool.query(sql, params);
    return res.rows;
  }
  const stmt = sqlite.prepare(toSqlite(sql));
  const isRead = /^\s*(select|with)/i.test(sql) || /returning/i.test(sql);
  if (isRead) return stmt.all(...params);
  stmt.run(...params);
  return [];
}

const db = {
  get isPg() { return isPg; },
  query,
  async all(sql, params) { return query(sql, params); },
  async one(sql, params) { const r = await query(sql, params); return r[0] || null; },
  async run(sql, params) { return query(sql, params); },

  /** Run fn inside a transaction. fn receives an object with the same all/one/run API. */
  async tx(fn) {
    if (isPg) {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        const api = {
          all: async (sql, p = []) => (await client.query(sql, p)).rows,
          one: async (sql, p = []) => (await client.query(sql, p)).rows[0] || null,
          run: async (sql, p = []) => { await client.query(sql, p); },
        };
        const out = await fn(api);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw err;
      } finally {
        client.release();
      }
    }
    sqlite.exec('BEGIN');
    try {
      const out = await fn({ all: db.all, one: db.one, run: db.run });
      sqlite.exec('COMMIT');
      return out;
    } catch (err) {
      try { sqlite.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
  },
};

async function addColumnIfMissing(table, column, definition) {
  if (isPg) {
    await query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${definition}`);
    return;
  }
  const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/**
 * Works with Neon, Render (internal or external URL), Supabase and local Postgres.
 * - No sslmode in the URL: TLS without certificate checks for remote hosts (Render's
 *   internal network uses self-signed certs), plain connection for localhost.
 * - sslmode=require/prefer/allow: treated the way psql/libpq does (encrypt, don't verify),
 *   instead of node-postgres' stricter default that rejects self-signed certs.
 * - sslmode=verify-full / verify-ca / disable: respected as written.
 */
function pgConnectionConfig(url) {
  let u;
  try { u = new URL(url); } catch (_) { return { connectionString: url }; }
  const host = u.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
  if (!mode) {
    return { connectionString: url, ssl: local ? false : { rejectUnauthorized: false } };
  }
  if (['require', 'prefer', 'allow'].includes(mode) && !u.searchParams.has('uselibpqcompat')) {
    u.searchParams.set('uselibpqcompat', 'true');
  }
  return { connectionString: u.toString() };
}

async function init() {
  if (isPg) {
    const { Pool } = require('pg');
    pgPool = new Pool({ ...pgConnectionConfig(DATABASE_URL), max: 5 });
  } else {
    const Database = require('better-sqlite3');
    const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
    fs.mkdirSync(dir, { recursive: true });
    sqlite = new Database(path.join(dir, 'store.db'));
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
  }

  const ID = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';

  await query(`CREATE TABLE IF NOT EXISTS products (
    id ${ID},
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price_paise INTEGER NOT NULL DEFAULT 0,
    unit TEXT NOT NULL DEFAULT 'per kg',
    category TEXT NOT NULL DEFAULT 'Fruits',
    image TEXT NOT NULL DEFAULT '',
    in_stock INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);

  await query(`CREATE TABLE IF NOT EXISTS orders (
    id ${ID},
    order_number TEXT NOT NULL UNIQUE,
    token TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    building TEXT NOT NULL DEFAULT '',
    floor TEXT NOT NULL DEFAULT '',
    house_number TEXT NOT NULL DEFAULT '',
    landmark TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    items_total_paise INTEGER NOT NULL DEFAULT 0,
    delivery_fee_paise INTEGER NOT NULL DEFAULT 0,
    total_paise INTEGER NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL DEFAULT 'Cash on delivery',
    status TEXT NOT NULL DEFAULT 'placed',
    payment_status TEXT NOT NULL DEFAULT 'unpaid',
    paid_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);

  await query(`CREATE TABLE IF NOT EXISTS order_items (
    id ${ID},
    order_id INTEGER NOT NULL,
    product_id INTEGER,
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT '',
    price_paise INTEGER NOT NULL DEFAULT 0,
    qty INTEGER NOT NULL DEFAULT 1,
    line_total_paise INTEGER NOT NULL DEFAULT 0
  )`);

  await query(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);

  // Migrations for databases created by earlier versions
  await addColumnIfMissing('orders', 'payment_status', "TEXT NOT NULL DEFAULT 'unpaid'");
  await addColumnIfMissing('orders', 'paid_at', "TEXT NOT NULL DEFAULT ''");

  await query(`CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)`);

  return db;
}

module.exports = { db, init };
