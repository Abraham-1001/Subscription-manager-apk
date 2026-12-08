/* ==========================================================================
   Recurrente · Capa de Autenticación, API REST y Sincronización Offline
   Modo dual:
     1) Backend Node.js + SQLite (/api/*) con sesiones por Bearer Token
     2) Modo local offline multiusuario 100% funcional en IndexedDB (ideal APK)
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

  let apiBase = (cfg.API_BASE || '').replace(/\/+$/, '');
  let authToken = null;
  let currentUser = null;
  let onUnauthorized = null;

  const listeners = new Set();
  const state = {
    mode: 'checking', // 'api' | 'local'
    online: navigator.onLine,
    syncing: false,
    pendingCount: 0,
    lastSync: null,
    serverVersion: null,
    apiBase: apiBase
  };

  function makeErr(message, opts = {}) {
    if (Err?.AppError) return new Err.AppError(message, opts);
    const e = new Error(message);
    Object.assign(e, opts);
    return e;
  }

  function isNativeCapacitor() {
    if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function') {
      return window.Capacitor.isNativePlatform();
    }
    return window.location.protocol === 'capacitor:' || window.location.protocol === 'file:';
  }

  function emit() {
    const snap = { ...state, apiBase };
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

  async function initConfig() {
    try {
      const saved = await Store.getSavedServerUrl();
      if (saved !== '') {
        apiBase = saved.replace(/\/+$/, '');
      } else {
        apiBase = (cfg.API_BASE || '').replace(/\/+$/, '');
      }
      state.apiBase = apiBase;
    } catch {
      apiBase = (cfg.API_BASE || '').replace(/\/+$/, '');
      state.apiBase = apiBase;
    }
  }

  async function setServerUrl(url) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    await Store.setSavedServerUrl(clean);
    apiBase = clean;
    state.apiBase = apiBase;
    await detectBackend();
    return state.mode;
  }

  function getServerUrl() {
    return apiBase;
  }

  async function apiFetch(endpoint, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeout || 15000);
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    if (authToken && !options.skipAuth) {
      headers.Authorization = `Bearer ${authToken}`;
    }

    try {
      const res = await fetch(`${apiBase}${endpoint}`, {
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
      return payload || {};
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof Error && err.name === 'AbortError') {
        throw makeErr('Tiempo de espera agotado al conectar con el servidor.', { code: 'TIMEOUT' });
      }
      throw err;
    }
  }

  async function detectBackend() {
    state.online = navigator.onLine;
    // En APK sin URL remota configurada, operar directamente en modo local sin esperar fallo de red
    if (!apiBase && isNativeCapacitor()) {
      state.mode = 'local';
      emit();
      return 'local';
    }
    if (!navigator.onLine) {
      state.mode = 'local';
      emit();
      return 'local';
    }
    try {
      const health = await apiFetch('/api/health', { timeout: 6000, skipAuth: true });
      if (health && health.status === 'ok') {
        state.mode = 'api';
        state.serverVersion = health.version || '3.1.0';
        state.serverDb = health.database || 'cloud';
        emit();
        return 'api';
      }
    } catch {
      // Sin servidor REST disponible: operar en modo local offline
    }
    state.mode = 'local';
    emit();
    return 'local';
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

  /* ==================== Autenticación multiusuario ==================== */
  async function restoreSession() {
    await initConfig();
    await detectBackend();

    const saved = await Store.getSession();
    if (!saved || !saved.user || !saved.user.id) {
      currentUser = null;
      authToken = null;
      await Store.setActiveUser(null);
      return null;
    }

    currentUser = saved.user;
    authToken = saved.token || null;
    await Store.setActiveUser(saved.user.id);

    // Si hay backend activo y token remoto, verificar que la sesión siga vigente
    if (state.mode === 'api' && authToken && saved.mode === 'api') {
      try {
        const res = await apiFetch('/api/auth/me', { timeout: 3500 });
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
        // Si falló por red temporal, conservar sesión offline
      }
    }

    return currentUser;
  }

  async function register({ name, email, password, confirm_password }) {
    await detectBackend();

    if (state.mode === 'api' && navigator.onLine) {
      const res = await apiFetch('/api/auth/register', {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({ name, email, password, confirm_password })
      });
      currentUser = res.user;
      authToken = res.token;
      await Store.upsertCachedRemoteUser({ id: res.user.id, name: res.user.name, email: res.user.email, password });
      await Store.saveSession({ user: res.user, token: res.token, mode: 'api', saved_at: new Date().toISOString() });
      await Store.setActiveUser(res.user.id);
      return { user: res.user, mode: 'api' };
    }

    // Modo local offline: crear cuenta aislada en IndexedDB
    const localUser = await Store.registerLocalUser({ name, email, password });
    currentUser = localUser;
    authToken = null;
    await Store.saveSession({ user: localUser, token: null, mode: 'local', saved_at: new Date().toISOString() });
    await Store.setActiveUser(localUser.id);
    return { user: localUser, mode: 'local' };
  }

  async function login({ email, password }) {
    await detectBackend();

    if (state.mode === 'api' && navigator.onLine) {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({ email, password })
      });
      currentUser = res.user;
      authToken = res.token;
      await Store.upsertCachedRemoteUser({ id: res.user.id, name: res.user.name, email: res.user.email, password });
      await Store.saveSession({ user: res.user, token: res.token, mode: 'api', saved_at: new Date().toISOString() });
      await Store.setActiveUser(res.user.id);
      return { user: res.user, mode: 'api' };
    }

    // Modo local offline
    const user = await Store.authenticateLocalUser(email, password);
    if (!user) {
      throw makeErr('Correo o contraseña incorrectos.', { code: 'INVALID_CREDENTIALS', status: 401 });
    }
    currentUser = user;
    authToken = null;
    await Store.saveSession({ user, token: null, mode: 'local', saved_at: new Date().toISOString() });
    await Store.setActiveUser(user.id);
    return { user, mode: 'local' };
  }

  async function logout() {
    if (state.mode === 'api' && authToken && navigator.onLine) {
      try {
        await apiFetch('/api/auth/logout', { method: 'POST', timeout: 3000 });
      } catch {
        // Ignorar fallo de red al cerrar sesión local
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
    if (!currentUser) throw makeErr('No hay sesión activa.', { code: 'NO_SESSION', status: 401 });

    if (state.mode === 'api' && authToken && navigator.onLine) {
      const res = await apiFetch('/api/auth/profile', {
        method: 'PUT',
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

    const updated = await Store.updateLocalUserProfile(currentUser.id, {
      name,
      currentPassword: current_password,
      newPassword: new_password
    });
    currentUser = updated;
    const sess = await Store.getSession();
    if (sess) await Store.saveSession({ ...sess, user: updated });
    return updated;
  }

  function getUser() {
    return currentUser ? { ...currentUser } : null;
  }

  /* ==================== Datos del usuario activo ==================== */
  function canUseRemoteApi() {
    return navigator.onLine && state.mode === 'api' && !!authToken;
  }

  async function loadAll() {
    if (!currentUser) throw makeErr('Inicia sesión para cargar tus datos.', { code: 'NO_SESSION', status: 401 });
    state.online = navigator.onLine;
    state.lastSync = await Store.getMeta('lastSync');
    await refreshPendingCount();
    await detectBackend();

    if (canUseRemoteApi() && state.pendingCount > 0) {
      await syncPending();
    }

    if (canUseRemoteApi()) {
      try {
        const [subsRes, paysRes, setRes] = await Promise.all([
          apiFetch('/api/subscriptions'),
          apiFetch('/api/payments'),
          apiFetch('/api/settings')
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
        // Fallback silencioso a datos locales de este usuario si se perdió la red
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

    // 1. Guardar inmediatamente en IndexedDB del usuario
    await Store.putSubscription(sub);

    // 2. Sincronizar con backend o encolar si aplica
    if (canUseRemoteApi()) {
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
        if (err.status === 400 || err.status === 401) throw err;
      }
    }

    if (authToken && (!navigator.onLine || state.mode === 'api')) {
      await Store.enqueue({ type: 'UPSERT_SUB', payload: sub });
      await refreshPendingCount();
      return { data: sub, queued: true };
    }
    return { data: sub, queued: false };
  }

  async function deleteSubscription(id) {
    await Store.deleteSubscription(id);

    if (canUseRemoteApi()) {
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

    if (authToken && (!navigator.onLine || state.mode === 'api')) {
      await Store.enqueue({ type: 'DELETE_SUB', payload: { id } });
      await refreshPendingCount();
      return { queued: true };
    }
    return { queued: false };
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

    if (canUseRemoteApi()) {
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

    if (authToken && (!navigator.onLine || state.mode === 'api')) {
      await Store.enqueue({
        type: 'PAY_SUB',
        payload: { subscription_id: sub.id, paid_at: paidAt, payment_id: paymentId }
      });
      await refreshPendingCount();
      return { payment, subscription: updatedSub, queued: true };
    }
    return { payment, subscription: updatedSub, queued: false };
  }

  async function deletePayment(id) {
    await Store.deletePayment(id);
    if (canUseRemoteApi()) {
      try {
        await apiFetch(`/api/payments/${encodeURIComponent(id)}`, { method: 'DELETE' });
        return { queued: false };
      } catch (err) {
        if (err.status === 401) throw err;
      }
    }
    if (authToken && (!navigator.onLine || state.mode === 'api')) {
      await Store.enqueue({ type: 'DELETE_PAY', payload: { id } });
      await refreshPendingCount();
      return { queued: true };
    }
    return { queued: false };
  }

  async function saveSettings(patch) {
    const saved = await Store.saveSettings(patch);
    if (canUseRemoteApi()) {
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
    if (authToken && (!navigator.onLine || state.mode === 'api')) {
      await Store.enqueue({ type: 'UPDATE_SETTINGS', payload: saved });
      await refreshPendingCount();
      return { data: saved, queued: true };
    }
    return { data: saved, queued: false };
  }

  async function syncPending() {
    if (state.syncing || !currentUser) return { synced: 0 };
    if (!navigator.onLine) {
      state.online = false;
      emit();
      return { synced: 0, offline: true };
    }

    await detectBackend();
    const queue = await Store.getQueue();
    if (queue.length === 0) {
      state.pendingCount = 0;
      emit();
      return { synced: 0 };
    }
    if (!canUseRemoteApi()) {
      return { synced: 0, localOnly: true };
    }

    state.syncing = true;
    emit();

    try {
      const res = await apiFetch('/api/sync', {
        method: 'POST',
        body: JSON.stringify({ operations: queue }),
        timeout: 8000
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
      if (state.mode === 'api') {
        try {
          const data = await apiFetch(`/api/rates?base=${encodeURIComponent(base)}`, { timeout: 5000, skipAuth: true });
          if (data && data.rates) {
            if (Store.getActiveUserId()) await Store.saveRates(data);
            return data;
          }
        } catch {}
      }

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
          const timer = setTimeout(() => controller.abort(), 4500);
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
    if (canUseRemoteApi()) {
      const res = await apiFetch('/api/seed', { method: 'POST' });
      await Store.replaceSnapshot(res);
      return res;
    }
    const local = await Store.seedLocalSample();
    return { ...local, settings: await Store.getSettings() };
  }

  async function resetAll() {
    if (canUseRemoteApi()) {
      const res = await apiFetch('/api/reset', { method: 'POST' });
      await Store.replaceSnapshot(res);
      return res;
    }
    await Store.clearAllData();
    return { subscriptions: [], payments: [], settings: await Store.getSettings() };
  }

  window.addEventListener('online', () => {
    state.online = true;
    emit();
  });
  window.addEventListener('offline', () => {
    state.online = false;
    emit();
  });

  window.RecurrenteAPI = {
    todayISO,
    addCycle,
    getState: () => ({ ...state, apiBase }),
    subscribe: (fn) => { listeners.add(fn); fn({ ...state, apiBase }); return () => listeners.delete(fn); },
    setUnauthorizedHandler: (fn) => { onUnauthorized = typeof fn === 'function' ? fn : null; },
    detectBackend,
    setServerUrl,
    getServerUrl,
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
