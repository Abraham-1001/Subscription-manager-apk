-- =====================================================================
--  Recurrente Mobile · Esquema PostgreSQL persistente (Neon / Supabase)
--  Nota: server.js crea automáticamente todas estas tablas al arrancar
--  cuando DATABASE_URL está configurada. Este archivo sirve de referencia.
-- =====================================================================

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
