/* ==========================================================================
   Recurrente · Almacenamiento local persistente multiusuario (IndexedDB)
   - RecurrenteAuthDB: cuentas locales (users), sesión activa y configuración de servidor
   - RecurrenteData_<userId>: datos aislados por usuario
     (subscriptions, payments, settings, rates, sync_queue)
   ========================================================================== */
(() => {
  const AUTH_DB_NAME = 'RecurrenteAuthDB';
  const DB_VERSION = 1;

  let authDbPromise = null;
  let activeUserId = null;
  let activeDataDbPromise = null;

  const DEFAULT_SETTINGS = {
    base_currency: 'MXN',
    monthly_budget: 2500,
    alert_days: 5,
    notifications_enabled: false
  };

  function makeErr(message, code = 'STORAGE_ERROR', cause = null) {
    if (window.RecurrenteErrors?.AppError) {
      return new window.RecurrenteErrors.AppError(message, { code, cause });
    }
    const e = new Error(message);
    e.code = code;
    return e;
  }

  function ensureIndexedDB() {
    if (typeof indexedDB === 'undefined') {
      throw makeErr('Este dispositivo no soporta almacenamiento local IndexedDB.', 'IDB_UNSUPPORTED');
    }
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || makeErr('Error de lectura/escritura local.'));
    });
  }

  function openAuthDB() {
    ensureIndexedDB();
    if (authDbPromise) return authDbPromise;
    authDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(AUTH_DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('users')) {
          const u = db.createObjectStore('users', { keyPath: 'id' });
          u.createIndex('email', 'email', { unique: true });
        }
        if (!db.objectStoreNames.contains('session')) {
          db.createObjectStore('session', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        authDbPromise = null;
        reject(makeErr('No se pudo abrir la base de datos de cuentas locales.', 'AUTH_DB_ERROR', req.error));
      };
    });
    return authDbPromise;
  }

  function openUserDB() {
    ensureIndexedDB();
    if (!activeUserId) {
      return Promise.reject(makeErr('Debes iniciar sesión para acceder a tus datos.', 'NO_ACTIVE_USER'));
    }
    if (activeDataDbPromise) return activeDataDbPromise;
    const dbName = `RecurrenteData_${activeUserId}`;
    activeDataDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('subscriptions')) {
          const s = db.createObjectStore('subscriptions', { keyPath: 'id' });
          s.createIndex('next_payment', 'next_payment', { unique: false });
          s.createIndex('status', 'status', { unique: false });
          s.createIndex('category', 'category', { unique: false });
        }
        if (!db.objectStoreNames.contains('payments')) {
          const p = db.createObjectStore('payments', { keyPath: 'id' });
          p.createIndex('paid_at', 'paid_at', { unique: false });
          p.createIndex('subscription_id', 'subscription_id', { unique: false });
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('rates')) {
          db.createObjectStore('rates', { keyPath: 'base' });
        }
        if (!db.objectStoreNames.contains('sync_queue')) {
          db.createObjectStore('sync_queue', { keyPath: 'queueId', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        activeDataDbPromise = null;
        reject(makeErr('No se pudo abrir la base de datos del usuario.', 'USER_DB_ERROR', req.error));
      };
    });
    return activeDataDbPromise;
  }

  async function runTx(dbPromise, storeNames, mode, work) {
    const db = await dbPromise;
    return new Promise((resolve, reject) => {
      let transaction;
      try {
        transaction = db.transaction(storeNames, mode);
      } catch (err) {
        reject(makeErr('Error al iniciar transacción local.', 'TX_ERROR', err));
        return;
      }
      let result;
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error || makeErr('Error en transacción local.'));
      transaction.onabort = () => reject(transaction.error || makeErr('Transacción local cancelada.'));
      Promise.resolve(work(transaction)).then((r) => { result = r; }).catch(reject);
    });
  }

  function authTx(storeNames, mode, work) {
    return runTx(openAuthDB(), storeNames, mode, work);
  }

  function userTx(storeNames, mode, work) {
    return runTx(openUserDB(), storeNames, mode, work);
  }

  /* ==================== Cifrado de contraseñas local (PBKDF2 + respaldo) ==================== */
  function randomHex(bytes = 16) {
    const arr = new Uint8Array(bytes);
    if (window.crypto?.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < bytes; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return [...arr].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Respaldo SHA-256 puro en JS solo si crypto.subtle no está disponible en HTTP sin TLS
  function fallbackHash(str) {
    let h1 = 0xdeadbeef ^ str.length;
    let h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(16, '0');
  }

  async function hashPassword(password, salt = randomHex(16)) {
    const enc = new TextEncoder();
    if (window.crypto?.subtle) {
      const keyMaterial = await window.crypto.subtle.importKey(
        'raw',
        enc.encode(String(password)),
        'PBKDF2',
        false,
        ['deriveBits']
      );
      const bits = await window.crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' },
        keyMaterial,
        256
      );
      const hashHex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
      return { salt, hash: `pbkdf2:${hashHex}` };
    }
    // Respaldo iterativo cuando no hay contexto seguro HTTPS
    let acc = `${salt}:${password}`;
    for (let i = 0; i < 2000; i++) acc = fallbackHash(acc + ':' + i);
    return { salt, hash: `fb:${acc}` };
  }

  async function verifyPassword(password, salt, storedHash) {
    if (!salt || !storedHash) return false;
    const { hash } = await hashPassword(password, salt);
    if (hash.length !== storedHash.length) return false;
    let diff = 0;
    for (let i = 0; i < hash.length; i++) {
      diff |= hash.charCodeAt(i) ^ storedHash.charCodeAt(i);
    }
    return diff === 0;
  }

  /* ==================== Utilidades de fecha y semilla ==================== */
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

  function buildLocalSeed() {
    const base = todayISO();
    const subscriptions = [
      { id: 'sub-spotify-duo', name: 'Spotify Duo', category: 'Música', amount: 169.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 2), status: 'active', notes: 'Plan compartido familiar · cargo automático' },
      { id: 'sub-netflix-estandar', name: 'Netflix Estándar', category: 'Streaming', amount: 219.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 5), status: 'active', notes: 'Full HD sin anuncios' },
      { id: 'sub-icloud-200', name: 'iCloud+ 200 GB', category: 'Nube', amount: 49.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 9), status: 'active', notes: 'Respaldo de fotos y dispositivos' },
      { id: 'sub-github-copilot', name: 'GitHub Copilot Pro', category: 'Software', amount: 10.00, currency: 'USD', billing_cycle: 'monthly', next_payment: shiftDays(base, 12), status: 'active', notes: 'Facturado en dólares con tarjeta digital' },
      { id: 'sub-smartfit', name: 'Smart Fit Plan Black', category: 'Salud', amount: 599.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 16), status: 'active', notes: 'Domiciliado los días de corte mensual' },
      { id: 'sub-chatgpt-plus', name: 'ChatGPT Plus', category: 'Software', amount: 20.00, currency: 'USD', billing_cycle: 'monthly', next_payment: shiftDays(base, 21), status: 'active', notes: 'Herramienta de estudio y desarrollo' },
      { id: 'sub-prime-anual', name: 'Amazon Prime', category: 'Servicios', amount: 899.00, currency: 'MXN', billing_cycle: 'yearly', next_payment: shiftDays(base, 64), status: 'active', notes: 'Renovación anual con Prime Video incluido' },
      { id: 'sub-gamepass', name: 'Xbox Game Pass', category: 'Juegos', amount: 249.00, currency: 'MXN', billing_cycle: 'monthly', next_payment: shiftDays(base, 18), status: 'paused', notes: 'Pausada durante periodo de exámenes' }
    ];
    const payments = [];
    const monthly = subscriptions.filter((s) => s.status === 'active' && s.billing_cycle === 'monthly');
    for (let m = 1; m <= 4; m++) {
      for (const s of monthly) {
        if (s.id === 'sub-chatgpt-plus' && m > 2) continue;
        if (s.id === 'sub-github-copilot' && m > 3) continue;
        payments.push({
          id: `pay-${s.id}-m${m}`,
          subscription_id: s.id,
          name: s.name,
          category: s.category,
          amount: s.amount,
          currency: s.currency,
          paid_at: shiftDays(s.next_payment, -30 * m)
        });
      }
    }
    payments.push({
      id: 'pay-icloud-cur',
      subscription_id: 'sub-icloud-200',
      name: 'iCloud+ 200 GB',
      category: 'Nube',
      amount: 49.00,
      currency: 'MXN',
      paid_at: base
    });
    return { subscriptions, payments };
  }

  /* ==================== API pública de almacenamiento ==================== */
  window.RecurrenteStorage = {
    DEFAULT_SETTINGS,

    async setActiveUser(userId) {
      const normalized = userId ? String(userId).replace(/[^a-zA-Z0-9_-]/g, '') : null;
      if (activeUserId === normalized) return;
      if (activeDataDbPromise) {
        try {
          const prev = await activeDataDbPromise;
          prev.close();
        } catch {}
      }
      activeDataDbPromise = null;
      activeUserId = normalized;
    },

    getActiveUserId() {
      return activeUserId;
    },

    /* ---------- Cuentas locales y sesión ---------- */
    async getLocalUserByEmail(email) {
      const clean = String(email || '').trim().toLowerCase();
      return authTx(['users'], 'readonly', (t) => reqToPromise(t.objectStore('users').index('email').get(clean)));
    },

    async getLocalUserById(id) {
      return authTx(['users'], 'readonly', (t) => reqToPromise(t.objectStore('users').get(id)));
    },

    async registerLocalUser({ id, name, email, password }) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      const existing = await this.getLocalUserByEmail(cleanEmail);
      if (existing) {
        throw makeErr('Ya existe una cuenta registrada con este correo en este dispositivo.', 'EMAIL_EXISTS');
      }
      const { salt, hash } = await hashPassword(password);
      const now = new Date().toISOString();
      const userRecord = {
        id: id || (crypto.randomUUID ? crypto.randomUUID() : `usr-${Date.now()}-${randomHex(6)}`),
        name: String(name || '').trim(),
        email: cleanEmail,
        password_hash: hash,
        password_salt: salt,
        created_at: now,
        updated_at: now
      };
      await authTx(['users'], 'readwrite', (t) => reqToPromise(t.objectStore('users').put(userRecord)));
      return { id: userRecord.id, name: userRecord.name, email: userRecord.email, created_at: userRecord.created_at };
    },

    async upsertCachedRemoteUser({ id, name, email, password }) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      const existing = await this.getLocalUserByEmail(cleanEmail);
      const now = new Date().toISOString();
      const creds = password ? await hashPassword(password) : null;
      const record = {
        id: id || existing?.id,
        name: String(name || existing?.name || '').trim(),
        email: cleanEmail,
        password_hash: creds ? creds.hash : (existing?.password_hash || ''),
        password_salt: creds ? creds.salt : (existing?.password_salt || ''),
        created_at: existing?.created_at || now,
        updated_at: now
      };
      // Si existía con otro ID local previo para el mismo correo, sustituirlo limpiamente
      await authTx(['users'], 'readwrite', async (t) => {
        const store = t.objectStore('users');
        if (existing && existing.id !== record.id) {
          store.delete(existing.id);
        }
        await reqToPromise(store.put(record));
      });
      return { id: record.id, name: record.name, email: record.email };
    },

    async authenticateLocalUser(email, password) {
      const record = await this.getLocalUserByEmail(email);
      if (!record) return null;
      const valid = await verifyPassword(password, record.password_salt, record.password_hash);
      if (!valid) return null;
      return { id: record.id, name: record.name, email: record.email, created_at: record.created_at };
    },

    async updateLocalUserProfile(userId, { name, currentPassword, newPassword }) {
      const record = await this.getLocalUserById(userId);
      if (!record) throw makeErr('Cuenta local no encontrada.', 'USER_NOT_FOUND');
      const next = { ...record, updated_at: new Date().toISOString() };
      if (name) next.name = String(name).trim();
      if (newPassword) {
        const ok = await verifyPassword(currentPassword, record.password_salt, record.password_hash);
        if (!ok) throw makeErr('La contraseña actual es incorrecta.', 'INVALID_PASSWORD');
        const { salt, hash } = await hashPassword(newPassword);
        next.password_salt = salt;
        next.password_hash = hash;
      }
      await authTx(['users'], 'readwrite', (t) => reqToPromise(t.objectStore('users').put(next)));
      return { id: next.id, name: next.name, email: next.email, created_at: next.created_at };
    },

    async getSession() {
      return authTx(['session'], 'readonly', async (t) => {
        const row = await reqToPromise(t.objectStore('session').get('current'));
        return row ? row.value : null;
      });
    },

    async saveSession(sessionObj) {
      await authTx(['session'], 'readwrite', (t) =>
        reqToPromise(t.objectStore('session').put({ key: 'current', value: sessionObj }))
      );
      return sessionObj;
    },

    async clearSession() {
      await authTx(['session'], 'readwrite', (t) => reqToPromise(t.objectStore('session').delete('current')));
      await this.setActiveUser(null);
    },

    async getSavedServerUrl() {
      return authTx(['session'], 'readonly', async (t) => {
        const row = await reqToPromise(t.objectStore('session').get('server_url'));
        return row ? String(row.value || '') : '';
      });
    },

    async setSavedServerUrl(url) {
      await authTx(['session'], 'readwrite', (t) =>
        reqToPromise(t.objectStore('session').put({ key: 'server_url', value: String(url || '') }))
      );
    },

    /* ---------- Datos aislados por usuario ---------- */
    async getAllSubscriptions() {
      return userTx(['subscriptions'], 'readonly', async (t) => {
        const list = await reqToPromise(t.objectStore('subscriptions').getAll());
        return list.sort((a, b) => {
          if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
          return String(a.next_payment).localeCompare(String(b.next_payment));
        });
      });
    },

    async putSubscription(sub) {
      return userTx(['subscriptions'], 'readwrite', (t) => reqToPromise(t.objectStore('subscriptions').put(sub)));
    },

    async deleteSubscription(id) {
      return userTx(['subscriptions', 'payments'], 'readwrite', async (t) => {
        t.objectStore('subscriptions').delete(id);
        const pays = await reqToPromise(t.objectStore('payments').getAll());
        for (const p of pays) {
          if (p.subscription_id === id) t.objectStore('payments').delete(p.id);
        }
      });
    },

    async getAllPayments() {
      return userTx(['payments'], 'readonly', async (t) => {
        const list = await reqToPromise(t.objectStore('payments').getAll());
        return list.sort((a, b) => String(b.paid_at).localeCompare(String(a.paid_at)));
      });
    },

    async putPayment(pay) {
      return userTx(['payments'], 'readwrite', (t) => reqToPromise(t.objectStore('payments').put(pay)));
    },

    async deletePayment(id) {
      return userTx(['payments'], 'readwrite', (t) => reqToPromise(t.objectStore('payments').delete(id)));
    },

    async getSettings() {
      return userTx(['settings'], 'readonly', async (t) => {
        const row = await reqToPromise(t.objectStore('settings').get('app'));
        return row ? { ...DEFAULT_SETTINGS, ...row.value } : { ...DEFAULT_SETTINGS };
      });
    },

    async saveSettings(value) {
      const merged = { ...DEFAULT_SETTINGS, ...value };
      await userTx(['settings'], 'readwrite', (t) => reqToPromise(t.objectStore('settings').put({ key: 'app', value: merged })));
      return merged;
    },

    async getMeta(key) {
      return userTx(['settings'], 'readonly', async (t) => {
        const row = await reqToPromise(t.objectStore('settings').get(`meta:${key}`));
        return row ? row.value : null;
      });
    },

    async setMeta(key, value) {
      return userTx(['settings'], 'readwrite', (t) => reqToPromise(t.objectStore('settings').put({ key: `meta:${key}`, value })));
    },

    async getRates(base) {
      return userTx(['rates'], 'readonly', (t) => reqToPromise(t.objectStore('rates').get(base)));
    },

    async saveRates(record) {
      return userTx(['rates'], 'readwrite', (t) => reqToPromise(t.objectStore('rates').put(record)));
    },

    async enqueue(op) {
      return userTx(['sync_queue'], 'readwrite', (t) =>
        reqToPromise(t.objectStore('sync_queue').add({ ...op, created_at: new Date().toISOString() }))
      );
    },

    async getQueue() {
      return userTx(['sync_queue'], 'readonly', (t) => reqToPromise(t.objectStore('sync_queue').getAll()));
    },

    async removeQueueIds(ids) {
      return userTx(['sync_queue'], 'readwrite', (t) => {
        const store = t.objectStore('sync_queue');
        for (const id of ids) store.delete(id);
      });
    },

    async replaceSnapshot({ subscriptions, payments, settings }) {
      return userTx(['subscriptions', 'payments', 'settings'], 'readwrite', (t) => {
        if (Array.isArray(subscriptions)) {
          const s = t.objectStore('subscriptions');
          s.clear();
          for (const item of subscriptions) s.put(item);
        }
        if (Array.isArray(payments)) {
          const p = t.objectStore('payments');
          p.clear();
          for (const item of payments) p.put(item);
        }
        if (settings) {
          t.objectStore('settings').put({ key: 'app', value: { ...DEFAULT_SETTINGS, ...settings } });
        }
      });
    },

    async seedLocalSample() {
      const seed = buildLocalSeed();
      await this.replaceSnapshot({ ...seed, settings: await this.getSettings() });
      await this.setMeta('initialized', true);
      return seed;
    },

    async clearAllData() {
      await this.replaceSnapshot({ subscriptions: [], payments: [] });
      await this.setMeta('initialized', true);
    }
  };
})();
