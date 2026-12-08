/* ==========================================================================
   Recurrente · Capa de Autenticación, API REST y Caché Offline
   Conecta directamente con el backend oficial configurado en config.js
   (PostgreSQL persistente) y mantiene caché + cola offline por usuario
   en IndexedDB cuando se pierde temporalmente la señal.
   ========================================================================== */
(() => {
  const Store = window.RecurrenteStorage;
  const Err = window.RecurrenteErrors;
  const cfg = window.APP_CONFIG || {};

  const FALLBACK_RATES = {
    MXN: { MXN: 1, USD: 0.05, EUR: 0.046 },
    USD: { MXN: 20.0, USD: 1, EUR: 0.92 },
    EUR: { MXN: 21.7, USD: 1.09, EUR: 1 }
  };

  // URL oficial fija desde config.js (si la app se abre en el mismo dominio, también funciona)
  const API_BASE = String(cfg.API_BASE || '').trim().replace(/\/+$/, '');
  let authToken = null;
  let currentUser = null;
  let onUnauthorized = null;

  const listeners = new Set();
  const state = {
    mode: 'api',          // siempre opera contra el servidor oficial (con caché offline si cae red)
    online: navigator.onLine,
    serverReady: false,
    syncing: false,
    pendingCount: 0,
    lastSync: null,
    serverVersion: null,
    serverDb: 'postgresql'
  };

  function makeErr(message, opts = {}) {
    if (Err?.AppError) return new Err.AppError(message, opts);
    const e = new Error(message);
    Object.assign(e, opts);
    return e;
  }

  function emit() {
    const snap = { ...state };
    listeners.forEach((fn) => {
      try { fn(snap); } catch (e) { console.error(e); }
    });
  }

  function todayISO() {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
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

  async function apiFetch(endpoint, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeout || 25000);
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    if (authToken && !options.skipAuth) {
      headers.Authorization = `Bearer ${authToken}`;
    }

    try {
      const res = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        signal: controller.signal,
        headers
      });
      clearTimeout(timeout);

      let payload = null;
      const text = await res.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          throw makeErr('El servidor devolvió una respuesta no válida.', { code: 'BAD_JSON', status: res.status });
        }
      }

      if (!res.ok) {
        const msg = payload?.error || `Error del servidor (HTTP ${res.status}).`;
        if (res.status === 401 && !options.skipAuth && typeof onUnauthorized === 'function') {
          onUnauthorized(msg);
        }
        throw makeErr(msg, {
          code: payload?.code || `HTTP_${res.status}`,
          status: res.status,
          field: payload?.field || null
        });
      }
      state.serverReady = true;
      return payload || {};
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof Error && err.name === 'AbortError') {
        throw makeErr('El servidor está tardando en responder (puede estar despertando). Intenta de nuevo en unos segundos.', { code: 'TIMEOUT' });
      }
      throw err;
    }
  }

  // Sonda ligera para despertar Render en segundo plano y actualizar el indicador visual
  async function checkHealth() {
    state.online = navigator.onLine;
    if (!navigator.onLine) {
      state.serverReady = false;
      emit();
      return false;
    }
    try {
      const health = await apiFetch('/api/health', { timeout: 45000, skipAuth: true });
      if (health && health.status === 'ok') {
        state.serverReady = true;
        state.serverVersion = health.version || '3.1.0';
        state.serverDb = health.database || 'postgresql';
        emit();
        return true;
      }
    } catch {
      state.serverReady = false;
      emit();
    }
    return false;
  }

  async function refreshPendingCount() {
    if (!Store.getActiveUserId()) {
      state.pendingCount = 0;
      emit();
      return 0;
    }
    const q = await Store.getQueue();
    state.pendingCount = q.length;
    emit();
    return q.length;
  }

  /* ==================== Autenticación (siempre contra el servidor oficial) ==================== */
  async function restoreSession() {
    // Disparar despertar del servidor sin bloquear la pantalla inicial
    checkHealth().catch(() => {});

    const saved = await Store.getSession();
    if (!saved || !saved.user || !saved.user.id || !saved.token) {
      currentUser = null;
      authToken = null;
      await Store.setActiveUser(null);
      return null;
    }

    currentUser = saved.user;
    authToken = saved.token;
    await Store.setActiveUser(saved.user.id);

    if (navigator.onLine) {
      try {
        const res = await apiFetch('/api/auth/me', { timeout: 20000 });
        if (res.user) {
          currentUser = res.user;
          await Store.saveSession({ ...saved, user: res.user });
        }
      } catch (err) {
        if (err.status === 401) {
          await Store.clearSession();
          currentUser = null;
          authToken = null;
          return null;
        }
        // Si falló por red temporal o cold start, conservar sesión en caché local
      }
    }

    return currentUser;
  }

  async function register({ name, email, password, confirm_password }) {
    if (!navigator.onLine) {
      throw makeErr('Necesitas conexión a internet para crear tu cuenta.', { code: 'OFFLINE' });
    }
    const res = await apiFetch('/api/auth/register', {
      method: 'POST',
      skipAuth: true,
      timeout: 55000,
      body: JSON.stringify({ name, email, password, confirm_password })
    });
    currentUser = res.user;
    authToken = res.token;
    await Store.upsertCachedRemoteUser({ id: res.user.id, name: res.user.name, email: res.user.email, password });
    await Store.saveSession({ user: res.user, token: res.token, saved_at: new Date().toISOString() });
    await Store.setActiveUser(res.user.id);
    emit();
    return { user: res.user };
  }

  async function login({ email, password }) {
    if (!navigator.onLine) {
      throw makeErr('Necesitas conexión a internet para iniciar sesión.', { code: 'OFFLINE' });
    }
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      skipAuth: true,
      timeout: 55000,
      body: JSON.stringify({ email, password })
    });
    currentUser = res.user;
    authToken = res.token;
    await Store.upsertCachedRemoteUser({ id: res.user.id, name: res.user.name, email: res.user.email, password });
    await Store.saveSession({ user: res.user, token: res.token, saved_at: new Date().toISOString() });
    await Store.setActiveUser(res.user.id);
    emit();
    return { user: res.user };
  }

  async function logout() {
    if (authToken && navigator.onLine) {
      try {
        await apiFetch('/api/auth/logout', { method: 'POST', timeout: 5000 });
      } catch {
        // Ignorar fallo de red al cerrar sesión
      }
    }
    authToken = null;
    currentUser = null;
    state.pendingCount = 0;
    state.lastSync = null;
    await Store.clearSession();
    emit();
  }

  async function updateProfile({ name, current_password, new_password, confirm_new_password }) {
    if (!currentUser || !authToken) throw makeErr('No hay sesión activa.', { code: 'NO_SESSION', status: 401 });
    if (!navigator.onLine) {
      throw makeErr('Necesitas conexión a internet para actualizar tu perfil o contraseña.', { code: 'OFFLINE' });
    }

    const res = await apiFetch('/api/auth/profile', {
      method: 'PUT',
      timeout: 30000,
      body: JSON.stringify({ name, current_password, new_password, confirm_new_password })
    });
    currentUser = res.user;
    await Store.upsertCachedRemoteUser({
      id: res.user.id,
      name: res.user.name,
      email: res.user.email,
      password: new_password || undefined
    });
    const sess = await Store.getSession();
    if (sess) await Store.saveSession({ ...sess, user: res.user });
    return res.user;
  }

  function getUser() {
    return currentUser ? { ...currentUser } : null;
  }

  /* ==================== Datos del usuario activo ==================== */
  function canReachServer() {
    return navigator.onLine && !!authToken;
  }

  async function loadAll() {
    if (!currentUser) throw makeErr('Inicia sesión para cargar tus datos.', { code: 'NO_SESSION', status: 401 });
    state.online = navigator.onLine;
    state.lastSync = await Store.getMeta('lastSync');
    await refreshPendingCount();

    if (canReachServer() && state.pendingCount > 0) {
      await syncPending();
    }

    if (canReachServer()) {
      try {
        const [subsRes, paysRes, setRes] = await Promise.all([
          apiFetch('/api/subscriptions', { timeout: 30000 }),
          apiFetch('/api/payments', { timeout: 30000 }),
          apiFetch('/api/settings', { timeout: 30000 })
        ]);
        const snapshot = {
          subscriptions: subsRes.data || [],
          payments: paysRes.data || [],
          settings: setRes.data || Store.DEFAULT_SETTINGS
        };
        await Store.replaceSnapshot(snapshot);
        await Store.setMeta('initialized', true);
        state.lastSync = new Date().toISOString();
        await Store.setMeta('lastSync', state.lastSync);
        emit();
        return snapshot;
      } catch (err) {
        if (err.status === 401) throw err;
        // Fallback temporal a caché local si se perdió la conexión durante la carga
      }
    }

    const [subscriptions, payments, settings] = await Promise.all([
      Store.getAllSubscriptions(),
      Store.getAllPayments(),
      Store.getSettings()
    ]);
    emit();
    return { subscriptions, payments, settings };
  }

  async function saveSubscription(input) {
    const isEdit = !!input.id;
    const sub = {
      id: input.id || (crypto.randomUUID ? crypto.randomUUID() : `sub-${Date.now()}-${Math.random().toString(16).slice(2)}`),
      name: String(input.name || '').trim(),
      category: input.category || 'Otros',
      amount: Math.round((Number(input.amount) + Number.EPSILON) * 100) / 100,
      currency: input.currency || 'MXN',
      billing_cycle: input.billing_cycle || 'monthly',
      next_payment: input.next_payment,
      status: input.status || 'active',
      notes: input.notes ? String(input.notes).trim() : null,
      updated_at: new Date().toISOString()
    };

    await Store.putSubscription(sub);

    if (canReachServer()) {
      try {
        const res = await apiFetch(isEdit ? `/api/subscriptions/${encodeURIComponent(sub.id)}` : '/api/subscriptions', {
          method: isEdit ? 'PUT' : 'POST',
          body: JSON.stringify(sub)
        });
        if (res.data) await Store.putSubscription(res.data);
        state.lastSync = new Date().toISOString();
        await Store.setMeta('lastSync', state.lastSync);
        emit();
        return { data: res.data || sub, queued: false };
      } catch (err) {
        if (err.status === 400 || err.status === 401 || err.status === 403) throw err;
      }
    }

    await Store.enqueue({ type: 'UPSERT_SUB', payload: sub });
    await refreshPendingCount();
    return { data: sub, queued: true };
  }

  async function deleteSubscription(id) {
    await Store.deleteSubscription(id);

    if (canReachServer()) {
      try {
        await apiFetch(`/api/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.lastSync = new Date().toISOString();
        await Store.setMeta('lastSync', state.lastSync);
        emit();
        return { queued: false };
      } catch (err) {
        if (err.status === 401) throw err;
      }
    }

    await Store.enqueue({ type: 'DELETE_SUB', payload: { id } });
    await refreshPendingCount();
    return { queued: true };
  }

  async function paySubscription(sub) {
    const paidAt = todayISO();
    const paymentId = crypto.randomUUID ? crypto.randomUUID() : `pay-${Date.now()}`;
    const nextPayment = addCycle(sub.next_payment, sub.billing_cycle);

    const payment = {
      id: paymentId,
      subscription_id: sub.id,
      name: sub.name,
      category: sub.category,
      amount: sub.amount,
      currency: sub.currency,
      paid_at: paidAt
    };
    const updatedSub = { ...sub, next_payment: nextPayment, updated_at: new Date().toISOString() };

    await Store.putPayment(payment);
    await Store.putSubscription(updatedSub);

    if (canReachServer()) {
      try {
        await apiFetch(`/api/subscriptions/${encodeURIComponent(sub.id)}/pay`, {
          method: 'POST',
          body: JSON.stringify({ paid_at: paidAt, payment_id: paymentId })
        });
        state.lastSync = new Date().toISOString();
        await Store.setMeta('lastSync', state.lastSync);
        emit();
        return { payment, subscription: updatedSub, queued: false };
      } catch (err) {
        if (err.status === 401) throw err;
      }
    }

    await Store.enqueue({
      type: 'PAY_SUB',
      payload: { subscription_id: sub.id, paid_at: paidAt, payment_id: paymentId }
    });
    await refreshPendingCount();
    return { payment, subscription: updatedSub, queued: true };
  }

  async function deletePayment(id) {
    await Store.deletePayment(id);
    if (canReachServer()) {
      try {
        await apiFetch(`/api/payments/${encodeURIComponent(id)}`, { method: 'DELETE' });
        return { queued: false };
      } catch (err) {
        if (err.status === 401) throw err;
      }
    }
    await Store.enqueue({ type: 'DELETE_PAY', payload: { id } });
    await refreshPendingCount();
    return { queued: true };
  }

  async function saveSettings(patch) {
    const saved = await Store.saveSettings(patch);
    if (canReachServer()) {
      try {
        await apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify(saved) });
        state.lastSync = new Date().toISOString();
        await Store.setMeta('lastSync', state.lastSync);
        emit();
        return { data: saved, queued: false };
      } catch (err) {
        if (err.status === 400 || err.status === 401) throw err;
      }
    }
    await Store.enqueue({ type: 'UPDATE_SETTINGS', payload: saved });
    await refreshPendingCount();
    return { data: saved, queued: true };
  }

  async function syncPending() {
    if (state.syncing || !currentUser) return { synced: 0 };
    if (!navigator.onLine) {
      state.online = false;
      emit();
      return { synced: 0, offline: true };
    }

    const queue = await Store.getQueue();
    if (queue.length === 0) {
      state.pendingCount = 0;
      emit();
      return { synced: 0 };
    }

    state.syncing = true;
    emit();

    try {
      const res = await apiFetch('/api/sync', {
        method: 'POST',
        body: JSON.stringify({ operations: queue }),
        timeout: 30000
      });
      const okIds = (res.results || []).filter((r) => r.ok).map((r) => r.queueId);
      if (okIds.length) await Store.removeQueueIds(okIds);
      if (res.snapshot) await Store.replaceSnapshot(res.snapshot);
      state.lastSync = res.synced_at || new Date().toISOString();
      await Store.setMeta('lastSync', state.lastSync);
      state.syncing = false;
      await refreshPendingCount();
      return { synced: okIds.length, snapshot: res.snapshot };
    } catch (err) {
      state.syncing = false;
      emit();
      return { synced: 0, error: err.message };
    }
  }

  /* ==================== API Externa de Tipos de Cambio ==================== */
  async function fetchExchangeRates(base = 'MXN', forceRefresh = false) {
    let cached = null;
    try {
      if (Store.getActiveUserId()) cached = await Store.getRates(base);
    } catch {}

    const ONE_HOUR = 3600 * 1000;
    if (!forceRefresh && cached && (Date.now() - Date.parse(cached.fetched_at)) < ONE_HOUR) {
      return cached;
    }

    if (navigator.onLine) {
      try {
        const data = await apiFetch(`/api/rates?base=${encodeURIComponent(base)}`, { timeout: 15000, skipAuth: true });
        if (data && data.rates) {
          if (Store.getActiveUserId()) await Store.saveRates(data);
          return data;
        }
      } catch {}

      const directProviders = [
        {
          name: 'open.er-api.com',
          url: `https://open.er-api.com/v6/latest/${base}`,
          parse: (j) => j?.rates ? { MXN: +j.rates.MXN, USD: +j.rates.USD, EUR: +j.rates.EUR } : null
        },
        {
          name: 'api.frankfurter.app',
          url: `https://api.frankfurter.app/latest?from=${base}&to=MXN,USD,EUR`,
          parse: (j) => j?.rates ? {
            MXN: base === 'MXN' ? 1 : +j.rates.MXN,
            USD: base === 'USD' ? 1 : +j.rates.USD,
            EUR: base === 'EUR' ? 1 : +j.rates.EUR
          } : null
        }
      ];
      for (const p of directProviders) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          const r = await fetch(p.url, { signal: controller.signal });
          clearTimeout(timer);
          if (!r.ok) continue;
          const j = await r.json();
          const rates = p.parse(j);
          if (rates && Number.isFinite(rates.MXN) && Number.isFinite(rates.USD) && Number.isFinite(rates.EUR)) {
            const record = { base, rates, source: p.name, fetched_at: new Date().toISOString(), cached: false };
            if (Store.getActiveUserId()) await Store.saveRates(record);
            return record;
          }
        } catch {}
      }
    }

    if (cached) return { ...cached, stale: true };
    return {
      base,
      rates: FALLBACK_RATES[base] || FALLBACK_RATES.MXN,
      source: 'referencia offline',
      fetched_at: new Date().toISOString(),
      stale: true
    };
  }

  async function seedSample() {
    if (!navigator.onLine) {
      throw makeErr('Necesitas conexión a internet para cargar datos de ejemplo.', { code: 'OFFLINE' });
    }
    const res = await apiFetch('/api/seed', { method: 'POST', timeout: 30000 });
    await Store.replaceSnapshot(res);
    return res;
  }

  async function resetAll() {
    if (!navigator.onLine) {
      throw makeErr('Necesitas conexión a internet para vaciar los datos de tu cuenta.', { code: 'OFFLINE' });
    }
    const res = await apiFetch('/api/reset', { method: 'POST', timeout: 30000 });
    await Store.replaceSnapshot(res);
    return res;
  }

  window.addEventListener('online', () => {
    state.online = true;
    emit();
  });
  window.addEventListener('offline', () => {
    state.online = false;
    state.serverReady = false;
    emit();
  });

  window.RecurrenteAPI = {
    todayISO,
    addCycle,
    getState: () => ({ ...state }),
    subscribe: (fn) => { listeners.add(fn); fn({ ...state }); return () => listeners.delete(fn); },
    setUnauthorizedHandler: (fn) => { onUnauthorized = typeof fn === 'function' ? fn : null; },
    checkHealth,
    restoreSession,
    register,
    login,
    logout,
    updateProfile,
    getUser,
    loadAll,
    saveSubscription,
    deleteSubscription,
    paySubscription,
    deletePayment,
    saveSettings,
    syncPending,
    fetchExchangeRates,
    seedSample,
    resetAll
  };
})();
