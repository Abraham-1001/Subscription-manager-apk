'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'www');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'recurrente-mobile.db');
const SESSION_DAYS = 30;

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

/* ==================== Base de datos SQLite multiusuario ==================== */
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

/* ==================== Registro en vivo de eventos SQLite (SSE) ==================== */
const sseClients = new Set();
const dbEvents = [];
const MAX_DB_EVENTS = 80;
let dbEventSeq = 0;

function notifyDbChange(action, table, summary, record = null) {
  const evt = {
    id: ++dbEventSeq,
    timestamp: new Date().toISOString(),
    action,
    table,
    summary,
    record
  };
  dbEvents.push(evt);
  if (dbEvents.length > MAX_DB_EVENTS) dbEvents.shift();

  console.log(`[SQLite] ${evt.timestamp} | ${action} ${table} | ${summary}`);

  if (sseClients.size > 0) {
    const chunk = `event: db-change\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
      }
    }
  }
}

db.exec(`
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

function getDbSnapshot() {
  const users = db.prepare('SELECT id, name, email, created_at, updated_at FROM users ORDER BY created_at DESC').all();
  const subscriptions = db.prepare('SELECT * FROM subscriptions ORDER BY updated_at DESC, name ASC').all();
  const payments = db.prepare('SELECT * FROM payments ORDER BY created_at DESC, paid_at DESC LIMIT 200').all();
  const settings = db.prepare('SELECT user_id, key, value, updated_at FROM user_settings ORDER BY user_id ASC, key ASC').all();
  const exchange_rates = db.prepare('SELECT * FROM exchange_rates ORDER BY fetched_at DESC').all();
  return {
    database: path.basename(DB_PATH),
    db_path: DB_PATH,
    timestamp: new Date().toISOString(),
    counts: {
      users: users.length,
      subscriptions: subscriptions.length,
      payments: payments.length,
      settings: settings.length,
      exchange_rates: exchange_rates.length
    },
    tables: { users, subscriptions, payments, settings, exchange_rates },
    recent_events: dbEvents.slice(-50).reverse()
  };
}

/* ==================== Utilidades de fecha, negocio y seguridad ==================== */
const VALID_CURRENCIES = new Set(['MXN', 'USD', 'EUR']);
const VALID_CYCLES = new Set(['weekly', 'monthly', 'quarterly', 'yearly']);
const VALID_STATUS = new Set(['active', 'paused']);
const VALID_CATEGORIES = new Set([
  'Streaming', 'Música', 'Software', 'Nube', 'Juegos', 'Salud', 'Servicios', 'Educación', 'Otros'
]);

const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const PERSON_NAME_RE = /^[\p{L}][\p{L}\s'.-]{1,59}$/u;
const SERVICE_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}\s&.+/'()_-]{0,79}$/u;

const FALLBACK_RATES = {
  MXN: { MXN: 1, USD: 0.05, EUR: 0.046 },
  USD: { MXN: 20.0, USD: 1, EUR: 0.92 },
  EUR: { MXN: 21.7, USD: 1.09, EUR: 1 }
};

const DEFAULT_SETTINGS = {
  base_currency: 'MXN',
  monthly_budget: 2500,
  alert_days: 5,
  notifications_enabled: false
};

// Protección básica contra fuerza bruta en login/registro
const authAttempts = new Map();
function checkRateLimit(ip) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const maxAttempts = 40;
  const key = ip || 'unknown';
  const entry = authAttempts.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  authAttempts.set(key, entry);
  return entry.count <= maxAttempts;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, storedHash) {
  if (!salt || !storedHash) return false;
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expiresAt);
  return { token, expires_at: expiresAt };
}

function getAuthenticatedUser(req) {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token || token.length < 16) return null;

  const row = db.prepare(`
    SELECT u.id, u.name, u.email, u.created_at, s.token, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);

  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return {
    token: row.token,
    user: { id: row.id, name: row.name, email: row.email, created_at: row.created_at }
  };
}

function todayISO() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function shiftDays(isoDate, days) {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addCycle(isoDate, cycle) {
  const [y, m, day] = isoDate.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1, day, 12, 0, 0));
  if (cycle === 'weekly') {
    d.setUTCDate(d.getUTCDate() + 7);
  } else {
    const months = cycle === 'monthly' ? 1 : cycle === 'quarterly' ? 3 : 12;
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const maxDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, maxDay));
  }
  return d.toISOString().slice(0, 10);
}

function isValidRealISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/* ==================== Validaciones estrictas por contexto ==================== */
function validatePersonName(raw) {
  const value = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!value) return { error: 'Ingresa tu nombre completo.', field: 'name' };
  if (value.length < 2 || value.length > 60) return { error: 'El nombre debe tener entre 2 y 60 caracteres.', field: 'name' };
  if (/\d/.test(value)) return { error: 'El nombre no debe contener números.', field: 'name' };
  if (!PERSON_NAME_RE.test(value)) return { error: 'El nombre solo acepta letras y espacios.', field: 'name' };
  return { value };
}

function validateEmail(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return { error: 'Ingresa tu correo electrónico.', field: 'email' };
  if (value.length > 120 || /\s/.test(value) || !EMAIL_RE.test(value)) {
    return { error: 'Ingresa un correo electrónico válido.', field: 'email' };
  }
  return { value };
}

function validateNewPassword(raw) {
  const value = String(raw ?? '');
  if (!value) return { error: 'Ingresa una contraseña.', field: 'password' };
  if (value.length < 8 || value.length > 128) return { error: 'La contraseña debe tener entre 8 y 128 caracteres.', field: 'password' };
  if (!/[A-ZÁÉÍÓÚÑ]/.test(value)) return { error: 'La contraseña debe incluir al menos una mayúscula.', field: 'password' };
  if (!/[a-záéíóúñ]/.test(value)) return { error: 'La contraseña debe incluir al menos una minúscula.', field: 'password' };
  if (!/[0-9]/.test(value)) return { error: 'La contraseña debe incluir al menos un número.', field: 'password' };
  return { value };
}

function validateSubscription(body, isUpdate = false) {
  if (!body || typeof body !== 'object') return { error: 'Cuerpo JSON inválido.' };

  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length < 2 || name.length > 80) {
    return { error: 'El nombre del servicio es obligatorio (2 a 80 caracteres).', field: 'name' };
  }
  if (/[<>]/.test(name) || !SERVICE_NAME_RE.test(name)) {
    return { error: 'El nombre del servicio contiene caracteres no permitidos.', field: 'name' };
  }

  const rawAmt = String(body.amount ?? '').trim();
  if (rawAmt === '' || !/^\d+(\.\d{1,2})?$/.test(rawAmt)) {
    return { error: 'El monto solo acepta números positivos con hasta 2 decimales.', field: 'amount' };
  }
  const amount = Number(rawAmt);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 999999.99) {
    return { error: 'El monto debe ser mayor a 0 y máximo 999,999.99.', field: 'amount' };
  }

  if (!VALID_CURRENCIES.has(body.currency)) {
    return { error: 'Moneda no válida (usa MXN, USD o EUR).', field: 'currency' };
  }
  if (!VALID_CYCLES.has(body.billing_cycle)) {
    return { error: 'Frecuencia no válida.', field: 'billing_cycle' };
  }

  const next_payment = String(body.next_payment ?? '').trim();
  if (!isValidRealISODate(next_payment)) {
    return { error: 'La fecha del próximo cobro debe ser una fecha válida (AAAA-MM-DD).', field: 'next_payment' };
  }
  const yr = Number(next_payment.slice(0, 4));
  const nowYear = new Date().getFullYear();
  if (yr < nowYear - 2 || yr > nowYear + 5) {
    return { error: `El año del próximo cobro debe estar entre ${nowYear - 2} y ${nowYear + 5}.`, field: 'next_payment' };
  }

  if (!VALID_CATEGORIES.has(body.category)) {
    return { error: 'Categoría no válida.', field: 'category' };
  }
  if (!VALID_STATUS.has(body.status)) {
    return { error: 'Estado no válido (activa o pausada).', field: 'status' };
  }

  const notesRaw = body.notes == null ? '' : String(body.notes).trim();
  if (notesRaw.length > 200) {
    return { error: 'Las notas no pueden superar 200 caracteres.', field: 'notes' };
  }
  if (/[<>]/.test(notesRaw)) {
    return { error: 'Las notas no pueden incluir los caracteres < o >.', field: 'notes' };
  }

  const id = body.id && typeof body.id === 'string' && body.id.length <= 64
    ? body.id
    : (isUpdate ? null : crypto.randomUUID());

  return {
    data: {
      id,
      name,
      category: body.category,
      amount: Math.round((amount + Number.EPSILON) * 100) / 100,
      currency: body.currency,
      billing_cycle: body.billing_cycle,
      next_payment,
      status: body.status,
      notes: notesRaw || null
    }
  };
}

function validateSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object') return { error: 'Preferencias inválidas.' };
  const out = {};

  if (patch.base_currency !== undefined) {
    if (!VALID_CURRENCIES.has(patch.base_currency)) {
      return { error: 'Moneda base no válida (MXN, USD o EUR).', field: 'base_currency' };
    }
    out.base_currency = patch.base_currency;
  }

  if (patch.monthly_budget !== undefined) {
    const txt = String(patch.monthly_budget).trim();
    if (txt === '' || !/^\d+(\.\d{1,2})?$/.test(txt)) {
      return { error: 'El presupuesto mensual solo acepta números positivos con hasta 2 decimales.', field: 'monthly_budget' };
    }
    const n = Number(txt);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
      return { error: 'El presupuesto debe estar entre 0 y 10,000,000.', field: 'monthly_budget' };
    }
    out.monthly_budget = Math.round((n + Number.EPSILON) * 100) / 100;
  }

  if (patch.alert_days !== undefined) {
    const txt = String(patch.alert_days).trim();
    if (!/^\d+$/.test(txt)) {
      return { error: 'Los días de anticipación deben ser un número entero positivo.', field: 'alert_days' };
    }
    const n = parseInt(txt, 10);
    if (!Number.isInteger(n) || n < 1 || n > 30) {
      return { error: 'Los días de anticipación deben estar entre 1 y 30.', field: 'alert_days' };
    }
    out.alert_days = n;
  }

  if (patch.notifications_enabled !== undefined) {
    out.notifications_enabled = Boolean(patch.notifications_enabled);
  }

  return { data: out };
}

/* ==================== Consultas aisladas por user_id ==================== */
function ensureUserSettings(userId) {
  const stmt = db.prepare('INSERT OR IGNORE INTO user_settings (user_id, key, value) VALUES (?, ?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    stmt.run(userId, k, JSON.stringify(v));
  }
}

function getUserSettings(userId) {
  ensureUserSettings(userId);
  const rows = db.prepare('SELECT key, value FROM user_settings WHERE user_id = ?').all(userId);
  const out = { ...DEFAULT_SETTINGS };
  for (const r of rows) {
    try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; }
  }
  return out;
}

function saveUserSettings(userId, validatedPatch) {
  ensureUserSettings(userId);
  const cur = getUserSettings(userId);
  const next = { ...cur, ...validatedPatch };
  const upsert = db.prepare(`
    INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `);
  for (const [k, v] of Object.entries(next)) {
    upsert.run(userId, k, JSON.stringify(v));
  }
  return next;
}

function listSubscriptions(userId) {
  return db.prepare(`
    SELECT id, name, category, amount, currency, billing_cycle, next_payment, status, notes, created_at, updated_at
    FROM subscriptions
    WHERE user_id = ?
    ORDER BY status ASC, next_payment ASC, name ASC
  `).all(userId);
}

function listPayments(userId) {
  return db.prepare(`
    SELECT p.id, p.subscription_id, COALESCE(s.name, p.sub_name) AS name,
           COALESCE(s.category, p.category) AS category, p.amount, p.currency, p.paid_at, p.created_at
    FROM payments p
    LEFT JOIN subscriptions s ON s.id = p.subscription_id AND s.user_id = p.user_id
    WHERE p.user_id = ?
    ORDER BY p.paid_at DESC, p.created_at DESC
    LIMIT 200
  `).all(userId);
}

function upsertSubscription(userId, sub) {
  // Verificar que si el ID existe, pertenezca al usuario actual
  const owner = db.prepare('SELECT user_id FROM subscriptions WHERE id = ?').get(sub.id);
  if (owner && owner.user_id !== userId) {
    const err = new Error('No tienes permiso para modificar esta suscripción.');
    err.status = 403;
    throw err;
  }

  db.prepare(`
    INSERT INTO subscriptions (id, user_id, name, category, amount, currency, billing_cycle, next_payment, status, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      category = excluded.category,
      amount = excluded.amount,
      currency = excluded.currency,
      billing_cycle = excluded.billing_cycle,
      next_payment = excluded.next_payment,
      status = excluded.status,
      notes = excluded.notes,
      updated_at = datetime('now')
  `).run(sub.id, userId, sub.name, sub.category, sub.amount, sub.currency, sub.billing_cycle, sub.next_payment, sub.status, sub.notes);

  return db.prepare('SELECT id, name, category, amount, currency, billing_cycle, next_payment, status, notes, created_at, updated_at FROM subscriptions WHERE id = ? AND user_id = ?').get(sub.id, userId);
}

function registerPayment(userId, subId, customDate, paymentId) {
  const sub = db.prepare('SELECT * FROM subscriptions WHERE id = ? AND user_id = ?').get(subId, userId);
  if (!sub) return null;
  const paidAt = isValidRealISODate(customDate) ? customDate : todayISO();
  const nextDate = addCycle(sub.next_payment, sub.billing_cycle);
  const pid = paymentId && typeof paymentId === 'string' && paymentId.length <= 64 ? paymentId : crypto.randomUUID();

  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT OR REPLACE INTO payments (id, user_id, subscription_id, sub_name, category, amount, currency, paid_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(pid, userId, sub.id, sub.name, sub.category, sub.amount, sub.currency, paidAt);
    db.prepare(`
      UPDATE subscriptions SET next_payment = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?
    `).run(nextDate, sub.id, userId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return {
    payment: db.prepare('SELECT id, subscription_id, sub_name AS name, category, amount, currency, paid_at, created_at FROM payments WHERE id = ? AND user_id = ?').get(pid, userId),
    subscription: db.prepare('SELECT id, name, category, amount, currency, billing_cycle, next_payment, status, notes, created_at, updated_at FROM subscriptions WHERE id = ? AND user_id = ?').get(sub.id, userId)
  };
}

function seedSampleDataForUser(userId) {
  ensureUserSettings(userId);
  db.prepare('DELETE FROM payments WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(userId);

  const base = todayISO();
  const prefix = userId.slice(0, 8);
  const sampleSubs = [
    { id: `sub-${prefix}-spotify`, name: 'Spotify Duo', category: 'Música', amount: 169.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 2), status: 'active', notes: 'Plan compartido familiar · cargo automático' },
    { id: `sub-${prefix}-netflix`, name: 'Netflix Estándar', category: 'Streaming', amount: 219.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 5), status: 'active', notes: 'Full HD sin anuncios' },
    { id: `sub-${prefix}-icloud`, name: 'iCloud+ 200 GB', category: 'Nube', amount: 49.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 9), status: 'active', notes: 'Respaldo de fotos y dispositivos' },
    { id: `sub-${prefix}-copilot`, name: 'GitHub Copilot Pro', category: 'Software', amount: 10.00, currency: 'USD', billing_cycle: 'monthly', next_payment: shiftDays(base, 12), status: 'active', notes: 'Facturado en dólares con tarjeta digital' },
    { id: `sub-${prefix}-smartfit`, name: 'Smart Fit Plan Black', category: 'Salud', amount: 599.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 16), status: 'active', notes: 'Domiciliado los días de corte mensual' },
    { id: `sub-${prefix}-chatgpt`, name: 'ChatGPT Plus', category: 'Software', amount: 20.00, currency: 'USD', billing_cycle: 'monthly', next_payment: shiftDays(base, 21), status: 'active', notes: 'Herramienta de estudio y desarrollo' },
    { id: `sub-${prefix}-prime`, name: 'Amazon Prime', category: 'Servicios', amount: 899.00, currency: 'MXN', billing_cycle: 'yearly', next_payment: shiftDays(base, 64), status: 'active', notes: 'Renovación anual con Prime Video incluido' },
    { id: `sub-${prefix}-gamepass`, name: 'Xbox Game Pass', category: 'Juegos', amount: 249.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 18), status: 'paused', notes: 'Pausada durante periodo de exámenes' }
  ];

  const insSub = db.prepare(`
    INSERT INTO subscriptions (id, user_id, name, category, amount, currency, billing_cycle, next_payment, status, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insPay = db.prepare(`
    INSERT INTO payments (id, user_id, subscription_id, sub_name, category, amount, currency, paid_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const s of sampleSubs) {
    insSub.run(s.id, userId, s.name, s.category, s.amount, s.currency, s.billing_cycle, s.next_payment, s.status, s.notes);
  }

  const monthlySubs = sampleSubs.filter((s) => s.status === 'active' && s.billing_cycle === 'monthly');
  for (let monthsAgo = 1; monthsAgo <= 4; monthsAgo++) {
    for (const s of monthlySubs) {
      if (s.name === 'ChatGPT Plus' && monthsAgo > 2) continue;
      if (s.name === 'GitHub Copilot Pro' && monthsAgo > 3) continue;
      const payDate = shiftDays(s.next_payment, -30 * monthsAgo);
      insPay.run(`pay-${s.id}-m${monthsAgo}`, userId, s.id, s.name, s.category, s.amount, s.currency, payDate);
    }
  }
  insPay.run(`pay-${prefix}-icloud-cur`, userId, `sub-${prefix}-icloud`, 'iCloud+ 200 GB', 'Nube', 49.00, 'MXN', base);
}

/* ==================== API externa de tipos de cambio ==================== */
async function getExchangeRates(baseCurrency) {
  const base = VALID_CURRENCIES.has(baseCurrency) ? baseCurrency : 'MXN';
  const cached = db.prepare('SELECT * FROM exchange_rates WHERE base = ?').get(base);
  const now = Date.now();
  const ONE_HOUR = 3600 * 1000;

  if (cached && (now - Date.parse(cached.fetched_at)) < ONE_HOUR) {
    return {
      base,
      rates: JSON.parse(cached.rates_json),
      source: cached.source,
      fetched_at: cached.fetched_at,
      cached: true
    };
  }

  const providers = [
    {
      name: 'open.er-api.com',
      url: `https://open.er-api.com/v6/latest/${base}`,
      extract: (json) => json && json.rates ? {
        MXN: Number(json.rates.MXN),
        USD: Number(json.rates.USD),
        EUR: Number(json.rates.EUR)
      } : null
    },
    {
      name: 'api.frankfurter.app',
      url: `https://api.frankfurter.app/latest?from=${base}&to=MXN,USD,EUR`,
      extract: (json) => json && json.rates ? {
        MXN: base === 'MXN' ? 1 : Number(json.rates.MXN),
        USD: base === 'USD' ? 1 : Number(json.rates.USD),
        EUR: base === 'EUR' ? 1 : Number(json.rates.EUR)
      } : null
    }
  ];

  for (const p of providers) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const res = await fetch(p.url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = await res.json();
      const rates = p.extract(json);
      if (rates && Number.isFinite(rates.MXN) && Number.isFinite(rates.USD) && Number.isFinite(rates.EUR)) {
        const fetchedAt = new Date().toISOString();
        db.prepare(`
          INSERT INTO exchange_rates (base, rates_json, source, fetched_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(base) DO UPDATE SET rates_json = excluded.rates_json, source = excluded.source, fetched_at = excluded.fetched_at
        `).run(base, JSON.stringify(rates), p.name, fetchedAt);
        notifyDbChange('UPSERT', 'exchange_rates', `Tasas base ${base} desde ${p.name}`, { base, rates, source: p.name });
        return { base, rates, source: p.name, fetched_at: fetchedAt, cached: false };
      }
    } catch {
      // Probar siguiente proveedor
    }
  }

  if (cached) {
    return {
      base,
      rates: JSON.parse(cached.rates_json),
      source: `${cached.source} (caché local)`,
      fetched_at: cached.fetched_at,
      cached: true,
      stale: true
    };
  }
  return {
    base,
    rates: FALLBACK_RATES[base],
    source: 'referencia local offline',
    fetched_at: new Date().toISOString(),
    cached: true,
    stale: true
  };
}

/* ==================== Utilidades HTTP ==================== */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp'
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function sendJSON(res, status, data) {
  const payload = JSON.stringify(data);
  setSecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        const err = new Error('El cuerpo de la solicitud supera el límite permitido (1 MB).');
        err.status = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('El cuerpo JSON debe ser un objeto válido.');
          err.status = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error('JSON mal formado.');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : (pathname === '/db' || pathname === '/db/') ? '/db-viewer.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { return sendJSON(res, 400, { error: 'Ruta inválida.' }); }
  const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  const blocked = ['.db', '.db-wal', '.db-shm', '.sql', '.env'];
  const baseName = path.basename(fullPath);
  if (!fullPath.startsWith(PUBLIC_DIR) || blocked.some((ext) => baseName.endsWith(ext))) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-cache, no-store, must-revalidate' : 'public, max-age=300'
    };

    setSecurityHeaders(res);
    res.writeHead(200, headers);
    fs.createReadStream(fullPath).pipe(res);
  });
}

/* ==================== Enrutador REST API ==================== */
async function handleAPI(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    /* ---------- Endpoints públicos ---------- */
    if (method === 'GET' && pathname === '/api/health') {
      const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
      const subCount = db.prepare('SELECT COUNT(*) AS c FROM subscriptions').get().c;
      return sendJSON(res, 200, {
        status: 'ok',
        service: 'recurrente-mobile-api',
        version: '3.0.0',
        database: 'sqlite',
        users: userCount,
        subscriptions: subCount,
        timestamp: new Date().toISOString()
      });
    }

    if (method === 'GET' && pathname === '/api/rates') {
      const base = (searchParams.get('base') || 'MXN').toUpperCase();
      const result = await getExchangeRates(base);
      return sendJSON(res, 200, result);
    }

    if (method === 'GET' && pathname === '/api/db/snapshot') {
      return sendJSON(res, 200, getDbSnapshot());
    }

    if (method === 'GET' && pathname === '/api/db/stream') {
      setSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(heartbeat); sseClients.delete(res); }
      }, 25000);
      heartbeat.unref();
      req.on('close', () => { clearInterval(heartbeat); sseClients.delete(res); });
      return;
    }

    /* ---------- Autenticación ---------- */
    if (method === 'POST' && pathname === '/api/auth/register') {
      if (!checkRateLimit(req.socket.remoteAddress)) {
        return sendJSON(res, 429, { error: 'Demasiados intentos. Espera unos minutos e intenta de nuevo.' });
      }
      const body = await readBody(req);
      const nRes = validatePersonName(body.name);
      if (nRes.error) return sendJSON(res, 400, { error: nRes.error, field: nRes.field });
      const eRes = validateEmail(body.email);
      if (eRes.error) return sendJSON(res, 400, { error: eRes.error, field: eRes.field });
      const pRes = validateNewPassword(body.password);
      if (pRes.error) return sendJSON(res, 400, { error: pRes.error, field: pRes.field });
      if (body.confirm_password !== undefined && String(body.confirm_password) !== pRes.value) {
        return sendJSON(res, 400, { error: 'Las contraseñas no coinciden.', field: 'confirm_password' });
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(eRes.value);
      if (existing) {
        return sendJSON(res, 409, { error: 'Ya existe una cuenta registrada con este correo.', field: 'email' });
      }

      const id = crypto.randomUUID();
      const { salt, hash } = hashPassword(pRes.value);
      db.prepare(`
        INSERT INTO users (id, name, email, password_hash, password_salt)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, nRes.value, eRes.value, hash, salt);
      ensureUserSettings(id);

      const session = createSession(id);
      const user = db.prepare('SELECT id, name, email, created_at FROM users WHERE id = ?').get(id);
      notifyDbChange('INSERT', 'users', `Nuevo usuario: ${user.name} (${user.email})`, user);
      return sendJSON(res, 201, { user, token: session.token, expires_at: session.expires_at });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (!checkRateLimit(req.socket.remoteAddress)) {
        return sendJSON(res, 429, { error: 'Demasiados intentos de inicio de sesión. Espera unos minutos.' });
      }
      const body = await readBody(req);
      const eRes = validateEmail(body.email);
      if (eRes.error) return sendJSON(res, 400, { error: eRes.error, field: eRes.field });
      const pass = String(body.password ?? '');
      if (!pass || pass.length > 128) {
        return sendJSON(res, 400, { error: 'Ingresa tu contraseña.', field: 'password' });
      }

      const record = db.prepare('SELECT * FROM users WHERE email = ?').get(eRes.value);
      if (!record || !verifyPassword(pass, record.password_salt, record.password_hash)) {
        return sendJSON(res, 401, { error: 'Correo o contraseña incorrectos.' });
      }

      const session = createSession(record.id);
      const user = { id: record.id, name: record.name, email: record.email, created_at: record.created_at };
      return sendJSON(res, 200, { user, token: session.token, expires_at: session.expires_at });
    }

    /* ---------- Middleware: Rutas protegidas por sesión ---------- */
    const auth = getAuthenticatedUser(req);
    if (!auth) {
      return sendJSON(res, 401, { error: 'Sesión no válida o expirada. Inicia sesión nuevamente.' });
    }
    const userId = auth.user.id;

    if (method === 'GET' && pathname === '/api/auth/me') {
      return sendJSON(res, 200, { user: auth.user });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(auth.token);
      return sendJSON(res, 200, { ok: true });
    }

    if (method === 'PUT' && pathname === '/api/auth/profile') {
      const body = await readBody(req);
      const record = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!record) return sendJSON(res, 404, { error: 'Usuario no encontrado.' });

      let nextName = record.name;
      if (body.name !== undefined) {
        const nRes = validatePersonName(body.name);
        if (nRes.error) return sendJSON(res, 400, { error: nRes.error, field: nRes.field });
        nextName = nRes.value;
      }

      let nextSalt = record.password_salt;
      let nextHash = record.password_hash;
      if (body.new_password) {
        if (!verifyPassword(String(body.current_password ?? ''), record.password_salt, record.password_hash)) {
          return sendJSON(res, 400, { error: 'La contraseña actual es incorrecta.', field: 'current_password' });
        }
        const pRes = validateNewPassword(body.new_password);
        if (pRes.error) return sendJSON(res, 400, { error: pRes.error, field: 'new_password' });
        if (String(body.confirm_new_password ?? '') !== pRes.value) {
          return sendJSON(res, 400, { error: 'La confirmación de contraseña no coincide.', field: 'confirm_new_password' });
        }
        if (String(body.current_password) === pRes.value) {
          return sendJSON(res, 400, { error: 'La nueva contraseña debe ser diferente a la actual.', field: 'new_password' });
        }
        const hashed = hashPassword(pRes.value);
        nextSalt = hashed.salt;
        nextHash = hashed.hash;
      }

      db.prepare(`
        UPDATE users SET name = ?, password_hash = ?, password_salt = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(nextName, nextHash, nextSalt, userId);

      const updated = db.prepare('SELECT id, name, email, created_at FROM users WHERE id = ?').get(userId);
      notifyDbChange('UPDATE', 'users', `Perfil actualizado: ${updated.name}`, updated);
      return sendJSON(res, 200, { user: updated });
    }

    /* ---------- Suscripciones del usuario ---------- */
    if (method === 'GET' && pathname === '/api/subscriptions') {
      return sendJSON(res, 200, { data: listSubscriptions(userId) });
    }

    if (method === 'POST' && pathname === '/api/subscriptions') {
      const body = await readBody(req);
      const { data, error, field } = validateSubscription(body, false);
      if (error) return sendJSON(res, 400, { error, field });
      const saved = upsertSubscription(userId, data);
      notifyDbChange('INSERT', 'subscriptions', `[${auth.user.email}] ${saved.name} · ${saved.amount} ${saved.currency}`, saved);
      return sendJSON(res, 201, { data: saved });
    }

    const subMatch = pathname.match(/^\/api\/subscriptions\/([^/]+)$/);
    if (subMatch) {
      const id = decodeURIComponent(subMatch[1]);
      if (method === 'PUT') {
        const body = await readBody(req);
        const { data, error, field } = validateSubscription({ ...body, id }, true);
        if (error) return sendJSON(res, 400, { error, field });
        const saved = upsertSubscription(userId, data);
        notifyDbChange('UPDATE', 'subscriptions', `[${auth.user.email}] ${saved.name} · ${saved.amount} ${saved.currency}`, saved);
        return sendJSON(res, 200, { data: saved });
      }
      if (method === 'DELETE') {
        const prev = db.prepare('SELECT id, name, amount, currency FROM subscriptions WHERE id = ? AND user_id = ?').get(id, userId);
        const info = db.prepare('DELETE FROM subscriptions WHERE id = ? AND user_id = ?').run(id, userId);
        if (info.changes > 0) {
          notifyDbChange('DELETE', 'subscriptions', `[${auth.user.email}] ${prev ? prev.name : id}`, prev || { id });
        }
        return sendJSON(res, 200, { deleted: info.changes > 0, id });
      }
    }

    const paySubMatch = pathname.match(/^\/api\/subscriptions\/([^/]+)\/pay$/);
    if (paySubMatch && method === 'POST') {
      const id = decodeURIComponent(paySubMatch[1]);
      const body = await readBody(req);
      const result = registerPayment(userId, id, body.paid_at, body.payment_id);
      if (!result) return sendJSON(res, 404, { error: 'Suscripción no encontrada.' });
      notifyDbChange('INSERT', 'payments', `[${auth.user.email}] ${result.payment.name} · ${result.payment.amount} ${result.payment.currency}`, result.payment);
      return sendJSON(res, 201, { data: result });
    }

    /* ---------- Pagos del usuario ---------- */
    if (method === 'GET' && pathname === '/api/payments') {
      return sendJSON(res, 200, { data: listPayments(userId) });
    }

    const payDelMatch = pathname.match(/^\/api\/payments\/([^/]+)$/);
    if (payDelMatch && method === 'DELETE') {
      const id = decodeURIComponent(payDelMatch[1]);
      const prev = db.prepare('SELECT id, sub_name, amount, currency, paid_at FROM payments WHERE id = ? AND user_id = ?').get(id, userId);
      const info = db.prepare('DELETE FROM payments WHERE id = ? AND user_id = ?').run(id, userId);
      if (info.changes > 0) {
        notifyDbChange('DELETE', 'payments', `[${auth.user.email}] ${prev ? prev.sub_name : id}`, prev || { id });
      }
      return sendJSON(res, 200, { deleted: info.changes > 0, id });
    }

    /* ---------- Preferencias del usuario ---------- */
    if (method === 'GET' && pathname === '/api/settings') {
      return sendJSON(res, 200, { data: getUserSettings(userId) });
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readBody(req);
      const { data, error, field } = validateSettingsPatch(body);
      if (error) return sendJSON(res, 400, { error, field });
      const saved = saveUserSettings(userId, data);
      notifyDbChange('UPDATE', 'user_settings', `[${auth.user.email}] ${saved.base_currency} · Presupuesto ${saved.monthly_budget}`, saved);
      return sendJSON(res, 200, { data: saved });
    }

    /* ---------- Sincronización offline por lotes (aislada por usuario) ---------- */
    if (method === 'POST' && pathname === '/api/sync') {
      const body = await readBody(req);
      const ops = Array.isArray(body.operations) ? body.operations : [];
      const results = [];

      for (const op of ops) {
        try {
          if (op.type === 'UPSERT_SUB') {
            const { data, error } = validateSubscription(op.payload, false);
            if (error) { results.push({ queueId: op.queueId, ok: false, error }); continue; }
            upsertSubscription(userId, data);
            results.push({ queueId: op.queueId, ok: true });
          } else if (op.type === 'DELETE_SUB') {
            db.prepare('DELETE FROM subscriptions WHERE id = ? AND user_id = ?').run(op.payload?.id, userId);
            results.push({ queueId: op.queueId, ok: true });
          } else if (op.type === 'PAY_SUB') {
            registerPayment(userId, op.payload?.subscription_id, op.payload?.paid_at, op.payload?.payment_id);
            results.push({ queueId: op.queueId, ok: true });
          } else if (op.type === 'DELETE_PAY') {
            db.prepare('DELETE FROM payments WHERE id = ? AND user_id = ?').run(op.payload?.id, userId);
            results.push({ queueId: op.queueId, ok: true });
          } else if (op.type === 'UPDATE_SETTINGS') {
            const { data, error } = validateSettingsPatch(op.payload || {});
            if (error) { results.push({ queueId: op.queueId, ok: false, error }); continue; }
            saveUserSettings(userId, data);
            results.push({ queueId: op.queueId, ok: true });
          } else {
            results.push({ queueId: op.queueId, ok: false, error: 'Operación desconocida.' });
          }
        } catch (err) {
          results.push({ queueId: op.queueId, ok: false, error: err.message });
        }
      }

      return sendJSON(res, 200, {
        processed: results.length,
        results,
        snapshot: {
          subscriptions: listSubscriptions(userId),
          payments: listPayments(userId),
          settings: getUserSettings(userId)
        },
        synced_at: new Date().toISOString()
      });
    }

    /* ---------- Exportación / Semilla / Reset del usuario ---------- */
    if (method === 'GET' && pathname === '/api/export') {
      const format = (searchParams.get('format') || 'json').toLowerCase();
      const subs = listSubscriptions(userId);
      const pays = listPayments(userId);
      const settings = getUserSettings(userId);

      if (format === 'csv') {
        const header = 'Nombre,Categoría,Monto,Moneda,Frecuencia,Próximo cobro,Estado,Notas';
        const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const lines = subs.map((s) => [
          s.name, s.category, s.amount, s.currency, s.billing_cycle, s.next_payment, s.status, s.notes || ''
        ].map(csvEsc).join(','));
        const csv = '\uFEFF' + [header, ...lines].join('\r\n');
        setSecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="recurrente-suscripciones-${todayISO()}.csv"`
        });
        return res.end(csv);
      }
      return sendJSON(res, 200, {
        exported_at: new Date().toISOString(),
        user: auth.user,
        settings,
        subscriptions: subs,
        payments: pays
      });
    }

    if (method === 'POST' && pathname === '/api/seed') {
      seedSampleDataForUser(userId);
      notifyDbChange('SEED', 'subscriptions', `[${auth.user.email}] Datos de ejemplo cargados`);
      return sendJSON(res, 200, {
        subscriptions: listSubscriptions(userId),
        payments: listPayments(userId),
        settings: getUserSettings(userId)
      });
    }

    if (method === 'POST' && pathname === '/api/reset') {
      db.prepare('DELETE FROM payments WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(userId);
      notifyDbChange('RESET', 'subscriptions', `[${auth.user.email}] Suscripciones y pagos vaciados`);
      return sendJSON(res, 200, {
        subscriptions: [],
        payments: [],
        settings: getUserSettings(userId)
      });
    }

    return sendJSON(res, 404, { error: 'Endpoint no encontrado.' });
  } catch (err) {
    console.error('[API Error]', err);
    const status = Number(err.status) || 500;
    const message = status >= 500
      ? 'Error interno del servidor. Intenta nuevamente.'
      : (err.message || 'Solicitud inválida.');
    return sendJSON(res, status, { error: message });
  }
}

/* ==================== Servidor HTTP ==================== */
const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      return handleAPI(req, res, url);
    }
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('[HTTP Error]', err);
    return sendJSON(res, 400, { error: 'URL o solicitud mal formada.' });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Recurrente Mobile API activa en http://localhost:${PORT}`);
    console.log(`Base de datos SQLite: ${DB_PATH}`);
  });
}

module.exports = { server, db };
