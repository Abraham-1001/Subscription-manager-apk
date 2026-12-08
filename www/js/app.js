/* ==========================================================================
   Recurrente · Aplicación principal móvil (APK / Web)
   - Sin funciones PWA (sin Service Worker, sin manifest, sin instalación web)
   - Autenticación multiusuario (Login / Registro / Perfil) con datos aislados
   - Validaciones contextuales en tiempo real en cada campo
   - Manejo centralizado de errores con mensajes claros
   ========================================================================== */
(() => {
  const API = window.RecurrenteAPI;
  const Store = window.RecurrenteStorage;
  const Catalog = window.RecurrenteCatalog;
  const V = window.RecurrenteValidators;
  const Err = window.RecurrenteErrors;
  const $ = (sel, root = document) => root.querySelector(sel);

  /* ==================== Estado de la aplicación ==================== */
  const app = {
    user: null,
    authTab: 'login',          // 'login' | 'register'
    view: 'overview',          // 'overview' | 'list' | 'analytics' | 'settings'
    overviewTab: 'monthly',    // 'monthly' | 'upcoming' | 'annual' | 'paid'
    subs: [],
    pays: [],
    settings: { ...Store.DEFAULT_SETTINGS },
    rates: {
      base: 'MXN',
      rates: { MXN: 1, USD: 0.05, EUR: 0.046 },
      source: 'cargando…',
      fetched_at: null,
      stale: false
    },
    conn: API.getState(),
    filters: {
      q: '',
      status: 'all',
      category: 'all',
      sort: 'next_payment'
    },
    editingId: null,
    busy: false
  };

  /* ==================== Utilerías de negocio y formato ==================== */
  const CYCLES = {
    weekly: 'Semanal',
    monthly: 'Mensual',
    quarterly: 'Trimestral',
    yearly: 'Anual'
  };

  const CYCLE_SHORT = {
    weekly: 'sem',
    monthly: 'mes',
    quarterly: 'trim',
    yearly: 'año'
  };

  const CYCLE_MONTH_FACTOR = {
    weekly: 52 / 12,
    monthly: 1,
    quarterly: 1 / 3,
    yearly: 1 / 12
  };

  const IDENTITY_PALETTE = [
    { bg: '#e6effb', ink: '#15438a' },
    { bg: '#e4f3ec', ink: '#17593a' },
    { bg: '#f6ece2', ink: '#7a4517' },
    { bg: '#eceaf6', ink: '#42357a' },
    { bg: '#f5e8eb', ink: '#7d2838' },
    { bg: '#e5f2f4', ink: '#165661' }
  ];

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
  }

  function avatarStyle(name) {
    let h = 0;
    const s = String(name || 'R');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 997;
    const p = IDENTITY_PALETTE[h % IDENTITY_PALETTE.length];
    return `background:${p.bg};color:${p.ink}`;
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  function renderServiceLogo(name) {
    const svg = Catalog && Catalog.getLogoSVG(name);
    if (svg) return `<span class="brand-logo-slot" aria-hidden="true">${svg}</span>`;
    return `<span class="sub-avatar" style="${avatarStyle(name)}" aria-hidden="true">${esc(initials(name))}</span>`;
  }

  function parseISO(s) {
    const [y, m, d] = String(s).split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function todayDate() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function daysUntil(isoDate) {
    return Math.round((parseISO(isoDate) - todayDate()) / 86400000);
  }

  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  function toBase(amount, fromCurrency) {
    const base = app.settings.base_currency || 'MXN';
    const val = Number(amount) || 0;
    if (!fromCurrency || fromCurrency === base) return round2(val);
    const rateFromBase = app.rates?.rates?.[fromCurrency];
    if (!rateFromBase || rateFromBase <= 0) return round2(val);
    return round2(val / rateFromBase);
  }

  function monthlyEquivalentBase(sub) {
    const factor = CYCLE_MONTH_FACTOR[sub.billing_cycle] || 1;
    return round2(toBase(sub.amount, sub.currency) * factor);
  }

  function fmtMoney(amount, currency = app.settings.base_currency || 'MXN', decimals = 2) {
    try {
      const formatted = new Intl.NumberFormat('es-MX', {
        style: 'currency',
        currency,
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
      }).format(Number(amount) || 0);
      return formatted.replace(/([^\d-])\s+(\d)/, '$1$2');
    } catch {
      return `${currency} ${(Number(amount) || 0).toFixed(decimals)}`;
    }
  }

  function fmtShortTime(isoStr) {
    if (!isoStr) return 'Sin sincronizar';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return 'Reciente';
    return new Intl.DateTimeFormat('es-MX', {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
    }).format(d);
  }

  function dueBadge(sub) {
    if (sub.status === 'paused') return '<span class="pill">Pausada</span>';
    const d = daysUntil(sub.next_payment);
    if (d < 0) return `<span class="pill neg">Vencido hace ${-d} d</span>`;
    if (d === 0) return '<span class="pill warn">Cobra hoy</span>';
    if (d <= app.settings.alert_days) return `<span class="pill warn">En ${d} d</span>`;
    return `<span class="pill pos">En ${d} d</span>`;
  }

  function setButtonLoading(btn, loading, loadingText) {
    if (!btn) return;
    if (loading) {
      btn.dataset.origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = loadingText || 'Procesando…';
    } else {
      btn.disabled = false;
      if (btn.dataset.origText) {
        btn.textContent = btn.dataset.origText;
        delete btn.dataset.origText;
      }
    }
  }

  /* ==================== Cálculos reconciliados ==================== */
  function computeMetrics() {
    const base = app.settings.base_currency || 'MXN';
    const active = app.subs.filter((s) => s.status === 'active');
    const paused = app.subs.filter((s) => s.status === 'paused');

    const monthlyItems = active.map((s) => ({ sub: s, monthlyBase: monthlyEquivalentBase(s) }));
    const monthlyTotal = round2(monthlyItems.reduce((acc, x) => acc + x.monthlyBase, 0));
    const annualTotal = round2(monthlyTotal * 12);

    const upcoming7 = active.filter((s) => daysUntil(s.next_payment) <= 7);
    const upcoming7Total = round2(upcoming7.reduce((acc, s) => acc + toBase(s.amount, s.currency), 0));
    const upcoming30 = active.filter((s) => daysUntil(s.next_payment) <= 30);

    const now = todayDate();
    const curYM = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const paidThisMonthRows = app.pays.filter((p) => String(p.paid_at).startsWith(curYM));
    const paidThisMonth = round2(paidThisMonthRows.reduce((acc, p) => acc + toBase(p.amount, p.currency), 0));

    const budget = Number(app.settings.monthly_budget) || 0;
    const remainingCommitted = round2(Math.max(0, monthlyTotal - paidThisMonth));
    const budgetPct = budget > 0 ? Math.round((monthlyTotal / budget) * 100) : 0;

    const catMap = new Map();
    for (const item of monthlyItems) {
      const cat = item.sub.category || 'Otros';
      catMap.set(cat, round2((catMap.get(cat) || 0) + item.monthlyBase));
    }
    const categories = [...catMap.entries()]
      .map(([label, value]) => ({
        label,
        value,
        share: monthlyTotal > 0 ? Math.round((value / monthlyTotal) * 100) : 0
      }))
      .sort((a, b) => b.value - a.value);

    const monthNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    const historyLabels = [];
    const historyPaid = [];
    const historyEstimated = [];
    for (let i = 4; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      historyLabels.push(monthNames[d.getMonth()]);
      const sum = round2(
        app.pays
          .filter((p) => String(p.paid_at).startsWith(ym))
          .reduce((acc, p) => acc + toBase(p.amount, p.currency), 0)
      );
      historyPaid.push(sum);
      historyEstimated.push(i === 0 ? monthlyTotal : sum);
    }

    const weekLabels = ['Días 1–7', 'Días 8–14', 'Días 15–21', 'Días 22–30'];
    const weekTotals = [0, 0, 0, 0];
    for (const s of active) {
      const d = daysUntil(s.next_payment);
      const amt = toBase(s.amount, s.currency);
      if (d <= 7) weekTotals[0] = round2(weekTotals[0] + amt);
      else if (d <= 14) weekTotals[1] = round2(weekTotals[1] + amt);
      else if (d <= 21) weekTotals[2] = round2(weekTotals[2] + amt);
      else if (d <= 30) weekTotals[3] = round2(weekTotals[3] + amt);
    }

    const projLabels = [];
    const projValues = [];
    for (let i = 0; i < 6; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
      projLabels.push(monthNames[d.getMonth()]);
      projValues.push(round2(monthlyTotal * (i + 1)));
    }

    const byCurrency = {};
    for (const s of active) {
      const mOrig = round2(Number(s.amount) * (CYCLE_MONTH_FACTOR[s.billing_cycle] || 1));
      byCurrency[s.currency] = round2((byCurrency[s.currency] || 0) + mOrig);
    }

    return {
      base, active, paused, monthlyTotal, annualTotal, upcoming7, upcoming7Total, upcoming30,
      paidThisMonth, paidThisMonthCount: paidThisMonthRows.length, budget, budgetPct,
      remainingCommitted, categories, historyLabels, historyPaid, historyEstimated,
      weekLabels, weekTotals, projLabels, projValues, byCurrency
    };
  }

  /* ==================== Notificaciones tipo Sonner ==================== */
  const activeToasts = new Map();

  function toast(message, options = {}) {
    const container = $('#toaster');
    if (!container) return;
    const id = `t-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const el = document.createElement('div');
    el.className = `toast-item${options.isError ? ' is-error' : ''}`;
    el.innerHTML = `<span>${esc(message)}</span>${
      options.actionLabel ? `<button class="toast-action" type="button">${esc(options.actionLabel)}</button>` : ''
    }`;
    container.appendChild(el);

    requestAnimationFrame(() => { el.dataset.mounted = 'true'; });

    const duration = options.duration || 3600;
    let remaining = duration;
    let startedAt = Date.now();
    let timer = null;

    const close = () => {
      if (timer) clearTimeout(timer);
      activeToasts.delete(id);
      el.dataset.closing = 'true';
      setTimeout(() => el.remove(), 220);
    };

    const startTimer = () => {
      startedAt = Date.now();
      timer = setTimeout(close, remaining);
    };

    const pauseTimer = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      remaining = Math.max(400, remaining - (Date.now() - startedAt));
    };

    el.addEventListener('mouseenter', pauseTimer);
    el.addEventListener('mouseleave', startTimer);

    const btn = el.querySelector('.toast-action');
    if (btn && typeof options.onAction === 'function') {
      btn.addEventListener('click', () => {
        options.onAction();
        close();
      });
    }

    activeToasts.set(id, { pauseTimer, startTimer });
    startTimer();
  }

  Err.setToastHandler(toast);

  document.addEventListener('visibilitychange', () => {
    activeToasts.forEach((t) => (document.hidden ? t.pauseTimer() : t.startTimer()));
  });

  /* ==================== Pantalla de Login / Registro ==================== */
  function updateAuthConnectionBadge() {
    const dot = $('#auth-mode-dot');
    const txt = $('#auth-mode-text');
    const urlInput = $('#auth-api-url');
    if (urlInput && document.activeElement !== urlInput) {
      urlInput.value = API.getServerUrl();
    }
    if (!dot || !txt) return;

    if (app.conn.mode === 'api') {
      dot.className = 'status-dot';
      txt.textContent = app.conn.apiBase
        ? `Servidor conectado: ${app.conn.apiBase}`
        : 'Conectado al servidor backend';
    } else if (!app.conn.online) {
      dot.className = 'status-dot offline';
      txt.textContent = 'Sin conexión · Las cuentas se guardan localmente en el dispositivo';
    } else {
      dot.className = 'status-dot';
      txt.textContent = 'Modo local en dispositivo · Datos privados por usuario en IndexedDB';
    }
  }

  function setAuthTab(tab) {
    app.authTab = tab === 'register' ? 'register' : 'login';
    const isReg = app.authTab === 'register';
    $('#tab-login')?.setAttribute('aria-selected', String(!isReg));
    $('#tab-register')?.setAttribute('aria-selected', String(isReg));
    $('#login-form').hidden = isReg;
    $('#register-form').hidden = !isReg;
    $('#auth-heading').textContent = isReg ? 'Crea tu cuenta personal' : 'Inicia sesión en tu cuenta';
    $('#auth-subtitle').textContent = isReg
      ? 'Guarda tus suscripciones, alertas y presupuesto de forma separada para tu usuario.'
      : 'Cada usuario conserva sus propias suscripciones, presupuesto e historial de pagos de forma privada.';
    V.clearFormErrors($('#login-form'));
    V.clearFormErrors($('#register-form'));
    setTimeout(() => (isReg ? $('#reg-name') : $('#login-email'))?.focus(), 30);
  }

  function showAuthScreen(message = '') {
    app.user = null;
    app.subs = [];
    app.pays = [];
    app.settings = { ...Store.DEFAULT_SETTINGS };
    closeSubModal();
    setDrawerOpen(false);
    $('#shell').hidden = true;
    $('#auth-screen').hidden = false;
    updateAuthConnectionBadge();
    setAuthTab('login');
    if (message) {
      const box = $('#login-form-error');
      if (box) {
        box.textContent = message;
        box.hidden = false;
      }
    }
  }

  function showAppShell() {
    $('#auth-screen').hidden = true;
    $('#shell').hidden = false;
    updateChrome();
  }

  function updatePasswordChecklist(containerSel, password) {
    const box = $(containerSel);
    if (!box) return;
    const rules = V.checkPasswordRules(password);
    box.querySelectorAll('.pass-rule').forEach((el) => {
      const key = el.dataset.rule;
      el.classList.toggle('is-ok', Boolean(rules[key]));
    });
  }

  async function enterAuthenticatedSession(user) {
    app.user = user;
    app.view = 'overview';
    app.filters = { q: '', status: 'all', category: 'all', sort: 'next_payment' };
    try {
      const data = await API.loadAll();
      app.subs = data.subscriptions || [];
      app.pays = data.payments || [];
      app.settings = data.settings || { ...Store.DEFAULT_SETTINGS };
      app.rates = await API.fetchExchangeRates(app.settings.base_currency, false);
    } catch (err) {
      Err.handle('enterSession', err, { fallback: 'No se pudieron cargar tus datos.' });
      if (err.status === 401) {
        showAuthScreen('Tu sesión expiró. Inicia sesión nuevamente.');
        return;
      }
    }
    showAppShell();
    render();
  }

  API.setUnauthorizedHandler((msg) => {
    if (app.user) {
      API.logout().catch(() => {});
      showAuthScreen(msg || 'Tu sesión expiró. Inicia sesión nuevamente.');
    }
  });

  /* ==================== Chrome (Sidebar, Usuario y Estado) ==================== */
  function updateChrome() {
    updateAuthConnectionBadge();
    if (!app.user) return;

    const uAvatar = $('#user-avatar');
    const uName = $('#user-name');
    const uEmail = $('#user-email');
    if (uAvatar) uAvatar.textContent = initials(app.user.name);
    if (uName) uName.textContent = app.user.name;
    if (uEmail) uEmail.textContent = app.user.email;

    const c = app.conn;
    const dot = $('#conn-dot');
    const label = $('#conn-label');
    const meta = $('#conn-meta');
    const syncBtn = $('#sidebar-sync-btn');
    const offlineBanner = $('#offline-banner');
    const offlineText = $('#offline-banner-text');

    if (c.syncing) {
      dot.className = 'status-dot syncing';
      label.textContent = 'Sincronizando…';
      meta.textContent = `${c.pendingCount} cambio(s) en cola`;
      syncBtn.hidden = true;
    } else if (!c.online) {
      dot.className = 'status-dot offline';
      label.textContent = 'Sin conexión';
      meta.textContent = c.pendingCount > 0
        ? `${c.pendingCount} cambio(s) guardados localmente`
        : 'Operando desde almacenamiento local';
      syncBtn.hidden = true;
    } else {
      dot.className = 'status-dot';
      const engine = c.mode === 'api'
        ? (c.serverDb === 'postgresql' ? 'PostgreSQL nube' : 'Servidor API')
        : 'Dispositivo local';
      label.textContent = c.pendingCount > 0 ? `En línea · ${c.pendingCount} pend.` : `En línea · ${engine}`;
      meta.textContent = c.lastSync ? `Sincronizado ${fmtShortTime(c.lastSync)}` : 'Almacenamiento por usuario listo';
      syncBtn.hidden = !(c.pendingCount > 0 && c.mode === 'api');
    }

    offlineBanner.hidden = c.online;
    if (!c.online) {
      offlineText.textContent = c.pendingCount > 0
        ? `Sin conexión. Tienes ${c.pendingCount} cambio(s) locales pendientes de sincronización.`
        : 'Sin conexión a internet. Puedes crear, editar o registrar pagos de forma local.';
    }

    const dueCount = app.subs.filter((s) => s.status === 'active' && daysUntil(s.next_payment) <= 7).length;
    const badge = $('#nav-due-count');
    if (badge) badge.textContent = dueCount > 0 ? String(dueCount) : '';

    const switcher = $('#currency-switcher');
    if (switcher) switcher.value = app.settings.base_currency || 'MXN';

    document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
      if (btn.dataset.view === app.view) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    const titles = {
      overview: 'Resumen',
      list: 'Suscripciones',
      analytics: 'Análisis y pagos',
      settings: 'Ajustes y cuenta'
    };
    const mt = $('#mobile-title');
    if (mt) mt.textContent = titles[app.view] || 'Recurrente';
  }

  /* ==================== Vistas ==================== */
  function render() {
    if (!app.user) return;
    updateChrome();
    const root = $('#view-root');
    if (!root) return;

    try {
      if (app.view === 'overview') renderOverview(root);
      else if (app.view === 'list') renderList(root);
      else if (app.view === 'analytics') renderAnalytics(root);
      else if (app.view === 'settings') renderSettings(root);
    } catch (err) {
      Err.handle('render', err, { banner: true, fallback: 'No se pudo renderizar esta vista.' });
    }
  }

  /* ---------- 1. Vista Resumen (Overview) ---------- */
  function renderOverview(root) {
    const m = computeMetrics();
    const firstName = String(app.user?.name || '').split(' ')[0];
    const finding = m.active.length === 0
      ? `Hola ${firstName}, aún no tienes suscripciones activas. Agrega la primera para calcular tu compromiso mensual.`
      : m.upcoming7.length > 0
        ? `${m.upcoming7.length} cobro${m.upcoming7.length === 1 ? '' : 's'} en los próximos 7 días suman ${fmtMoney(m.upcoming7Total, m.base)} · ${m.budget > 0 ? `${m.budgetPct}% del presupuesto mensual` : `${m.active.length} activas`}.`
        : `Sin cobros en los próximos 7 días · ${m.active.length} suscripciones activas${m.budget > 0 ? ` (${m.budgetPct}% del presupuesto)` : ''}.`;

    const overBudget = m.budget > 0 && m.monthlyTotal > m.budget;
    const budgetDeltaHtml = m.budget > 0
      ? (overBudget
          ? `<span class="neg">+${fmtMoney(round2(m.monthlyTotal - m.budget), m.base)}</span> sobre tu límite`
          : `${m.budgetPct}% de ${fmtMoney(m.budget, m.base)}`)
      : `${m.active.length} activas · ${m.paused.length} pausadas`;

    const upcomingRows = m.active.slice(0, 4);

    root.innerHTML = `
      <div class="title-row">
        <div class="title-block">
          <h1>Resumen</h1>
          <p class="title-finding">${esc(finding)}</p>
        </div>
        <div class="title-actions">
          <span class="stamp">Tasa ${esc(m.base)} · ${esc(app.rates.source)}</span>
          <button class="btn btn-primary" type="button" data-action="new-sub">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5" stroke-linecap="round"/></svg>
            Nueva suscripción
          </button>
        </div>
      </div>

      <div class="grid-12">
        <section class="panel panel-kpi-chart span-12" aria-label="Indicadores y tendencia">
          <div class="kpi-tabs" role="tablist" aria-label="Serie del gráfico">
            <button class="kpi-tab" role="tab" type="button" data-kpi-tab="monthly" aria-selected="${app.overviewTab === 'monthly'}">
              <span class="kpi-tab-label">Gasto mensual</span>
              <span class="kpi-tab-value is-lead">${fmtMoney(m.monthlyTotal, m.base)}</span>
              <span class="kpi-tab-sub">${budgetDeltaHtml}</span>
            </button>
            <button class="kpi-tab" role="tab" type="button" data-kpi-tab="upcoming" aria-selected="${app.overviewTab === 'upcoming'}">
              <span class="kpi-tab-label">Cobros en 7 días</span>
              <span class="kpi-tab-value">${fmtMoney(m.upcoming7Total, m.base)}</span>
              <span class="kpi-tab-sub">${m.upcoming7.length} ${m.upcoming7.length === 1 ? 'servicio pendiente' : 'servicios pendientes'}</span>
            </button>
            <button class="kpi-tab" role="tab" type="button" data-kpi-tab="annual" aria-selected="${app.overviewTab === 'annual'}">
              <span class="kpi-tab-label">Proyección anual</span>
              <span class="kpi-tab-value">${fmtMoney(m.annualTotal, m.base)}</span>
              <span class="kpi-tab-sub">${m.active.length} activas convertidas a ${esc(m.base)}</span>
            </button>
            <button class="kpi-tab" role="tab" type="button" data-kpi-tab="paid" aria-selected="${app.overviewTab === 'paid'}">
              <span class="kpi-tab-label">Pagado este mes</span>
              <span class="kpi-tab-value">${fmtMoney(m.paidThisMonth, m.base)}</span>
              <span class="kpi-tab-sub">${m.paidThisMonthCount} ${m.paidThisMonthCount === 1 ? 'pago registrado' : 'pagos registrados'}</span>
            </button>
          </div>

          <div class="chart-body">
            <div class="chart-head">
              <h3 id="overview-chart-title"></h3>
              <span class="panel-meta" id="overview-chart-meta"></span>
            </div>
            <div class="chart-wrap" id="overview-chart"></div>
            <div class="chart-foot">
              <span id="overview-chart-note"></span>
              <span>Moneda base: ${esc(m.base)}</span>
            </div>
          </div>
        </section>
      </div>

      <div class="grid-12">
        <section class="section-block span-7" aria-labelledby="upcoming-heading">
          <div class="section-head">
            <h2 id="upcoming-heading">Próximos cobros</h2>
            <button class="card-link" type="button" data-view-jump="list">
              Ver todas (${app.subs.length})
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
          </div>
          ${upcomingRows.length ? `
            <div class="cards-grid-2">
              ${upcomingRows.map((s) => {
                const baseAmt = toBase(s.amount, s.currency);
                const showConverted = s.currency !== m.base;
                return `
                  <article class="sub-card">
                    <div class="sub-card-top">
                      <div class="sub-identity">
                        ${renderServiceLogo(s.name)}
                        <div class="sub-text">
                          <span class="sub-name">${esc(s.name)}</span>
                          <span class="sub-subline">${esc(s.category)} · ${CYCLES[s.billing_cycle]}</span>
                        </div>
                      </div>
                      ${dueBadge(s)}
                    </div>

                    <div class="sub-card-price">
                      <span class="sub-card-amount">${fmtMoney(s.amount, s.currency)}</span>
                      ${showConverted ? `<span class="sub-card-converted">≈ ${fmtMoney(baseAmt, m.base)}</span>` : `<span class="sub-card-cycle">${CYCLES[s.billing_cycle]}</span>`}
                    </div>

                    <div class="sub-card-foot">
                      <span class="sub-card-date">${esc(s.next_payment)}</span>
                      <button class="action-link" type="button" data-pay="${esc(s.id)}">Registrar pago</button>
                    </div>
                  </article>
                `;
              }).join('')}
            </div>
          ` : `
            <div class="panel empty-state">
              <h3>Sin cobros programados</h3>
              <p>Registra tus suscripciones para ver qué cargos vencen primero, o carga datos de ejemplo desde Ajustes.</p>
              <button class="btn btn-primary btn-sm" type="button" data-action="new-sub">Agregar suscripción</button>
            </div>
          `}
        </section>

        <section class="panel panel-stretch span-5" aria-labelledby="budget-heading">
          <div class="panel-head">
            <h2 id="budget-heading">Presupuesto mensual</h2>
            <button class="card-link" type="button" data-view-jump="settings">
              Ajustar límite
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
          </div>

          <div class="budget-section">
            <div class="chart-wrap" id="overview-plan-chart"></div>
            <div class="budget-legend">
              <span class="legend-item"><span class="legend-swatch" style="background:var(--chart-1)"></span>Pagado (${fmtMoney(m.paidThisMonth, m.base)})</span>
              <span class="legend-item"><span class="legend-swatch" style="background:#b7cef0"></span>Por cobrar (${fmtMoney(m.remainingCommitted, m.base)})</span>
            </div>
          </div>

          <div class="cat-subhead">
            <h3>Gasto por categoría</h3>
            <span class="panel-meta">Equivalente mensual</span>
          </div>
          <div class="chart-wrap" id="overview-cat-chart"></div>
        </section>
      </div>
    `;

    drawOverviewCharts(m);
  }

  function drawOverviewCharts(m) {
    const chartEl = $('#overview-chart');
    const titleEl = $('#overview-chart-title');
    const metaEl = $('#overview-chart-meta');
    const noteEl = $('#overview-chart-note');
    const moneyFmt = (v) => fmtMoney(v, m.base, 0);
    const moneyDec = (v) => fmtMoney(v, m.base, 2);

    if (chartEl && window.Charts) {
      if (app.overviewTab === 'monthly') {
        titleEl.textContent = 'Evolución del gasto mensual y mes en curso';
        metaEl.textContent = m.budget > 0 ? `Límite mensual: ${fmtMoney(m.budget, m.base)}` : 'Últimos 5 meses';
        noteEl.textContent = 'Las columnas anteriores suman pagos registrados; la columna actual refleja el gasto mensual comprometido.';
        Charts.bars(chartEl, {
          labels: m.historyLabels,
          values: m.historyEstimated,
          highlight: m.historyEstimated.length - 1,
          height: 184,
          format: moneyDec,
          tickFormat: moneyFmt,
          reference: m.budget > 0 ? { value: m.budget, label: `Límite ${moneyFmt(m.budget)}` } : undefined
        });
      } else if (app.overviewTab === 'upcoming') {
        titleEl.textContent = 'Agenda de cobros en los próximos 30 días';
        metaEl.textContent = `${m.upcoming30.length} cobros próximos`;
        noteEl.textContent = 'La primera barra agrupa los cargos con vencimiento en los próximos 7 días.';
        Charts.bars(chartEl, {
          labels: m.weekLabels,
          values: m.weekTotals,
          highlight: 0,
          height: 184,
          format: moneyDec,
          tickFormat: moneyFmt
        });
      } else if (app.overviewTab === 'annual') {
        titleEl.textContent = 'Proyección acumulada a 6 meses';
        metaEl.textContent = `${fmtMoney(m.annualTotal, m.base)} estimados al año`;
        noteEl.textContent = 'El tramo punteado proyecta el gasto acumulado si mantienes tus suscripciones activas actuales.';
        Charts.line(chartEl, {
          labels: m.projLabels,
          series: [{ name: 'Acumulado', values: m.projValues }],
          height: 184,
          today: 0,
          todayLabel: 'Mes actual',
          endLabel: true,
          format: moneyDec,
          tickFormat: moneyFmt
        });
      } else {
        titleEl.textContent = 'Pagos registrados por mes';
        metaEl.textContent = `${app.pays.length} movimientos en historial`;
        noteEl.textContent = 'Incluye únicamente cobros confirmados manualmente con "Registrar pago".';
        Charts.bars(chartEl, {
          labels: m.historyLabels,
          values: m.historyPaid,
          highlight: m.historyPaid.length - 1,
          height: 184,
          format: moneyDec,
          tickFormat: moneyFmt
        });
      }
    }

    const planEl = $('#overview-plan-chart');
    if (planEl && window.Charts) {
      const cap = m.budget > 0 ? m.budget : Math.max(m.monthlyTotal, 1);
      Charts.plan(planEl, [{
        label: 'Compromiso del mes',
        planned: cap,
        spent: m.paidThisMonth,
        committed: m.remainingCommitted
      }], { format: moneyDec, scale: 'row' });
    }

    const catEl = $('#overview-cat-chart');
    if (catEl && window.Charts) {
      const topCats = m.categories.slice(0, 5);
      if (topCats.length) {
        Charts.barList(catEl, topCats.map((c) => ({ label: c.label, value: c.value })), {
          format: moneyDec,
          thin: true
        });
      } else {
        catEl.innerHTML = '<p class="panel-meta">Sin categorías activas todavía.</p>';
      }
    }
  }

  /* ---------- 2. Vista Suscripciones (List) ---------- */
  function renderList(root) {
    const m = computeMetrics();
    const cats = [...new Set(app.subs.map((s) => s.category || 'Otros'))].sort();

    let rows = app.subs.filter((s) => {
      if (app.filters.status !== 'all' && s.status !== app.filters.status) return false;
      if (app.filters.category !== 'all' && s.category !== app.filters.category) return false;
      if (app.filters.q) {
        const q = app.filters.q.toLowerCase();
        const hay = `${s.name} ${s.category} ${s.notes || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    rows.sort((a, b) => {
      if (app.filters.sort === 'amount_desc') return monthlyEquivalentBase(b) - monthlyEquivalentBase(a);
      if (app.filters.sort === 'name') return a.name.localeCompare(b.name, 'es');
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      return String(a.next_payment).localeCompare(String(b.next_payment));
    });

    root.innerHTML = `
      <div class="title-row">
        <div class="title-block">
          <h1>Suscripciones</h1>
          <p class="title-finding">${m.active.length} activas (${fmtMoney(m.monthlyTotal, m.base)}/mes) · ${m.paused.length} pausadas</p>
        </div>
        <div class="title-actions">
          <button class="btn" type="button" data-action="export-csv">Exportar CSV</button>
          <button class="btn btn-primary" type="button" data-action="new-sub">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5" stroke-linecap="round"/></svg>
            Nueva suscripción
          </button>
        </div>
      </div>

      <div class="toolbar">
        <div class="search-box">
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3" stroke-linecap="round"/></svg>
          <input class="input" id="filter-search" type="search" maxlength="80" value="${esc(app.filters.q)}" placeholder="Buscar servicio o nota…" aria-label="Buscar suscripciones">
        </div>

        <div class="segmented" role="group" aria-label="Filtrar por estado">
          <button type="button" data-filter-status="all" aria-pressed="${app.filters.status === 'all'}">Todas</button>
          <button type="button" data-filter-status="active" aria-pressed="${app.filters.status === 'active'}">Activas</button>
          <button type="button" data-filter-status="paused" aria-pressed="${app.filters.status === 'paused'}">Pausadas</button>
        </div>

        <select class="select" id="filter-category" aria-label="Filtrar por categoría">
          <option value="all">Todas las categorías</option>
          ${cats.map((c) => `<option value="${esc(c)}" ${app.filters.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>

        <select class="select" id="filter-sort" aria-label="Ordenar suscripciones">
          <option value="next_payment" ${app.filters.sort === 'next_payment' ? 'selected' : ''}>Próximo cobro</option>
          <option value="amount_desc" ${app.filters.sort === 'amount_desc' ? 'selected' : ''}>Mayor gasto mensual</option>
          <option value="name" ${app.filters.sort === 'name' ? 'selected' : ''}>Nombre A–Z</option>
        </select>

        <span class="toolbar-spacer"></span>
        <span class="stamp">${rows.length} de ${app.subs.length}</span>
      </div>

      <section aria-label="Listado de suscripciones">
        ${rows.length ? `
          <div class="cards-grid-3">
            ${rows.map((s) => {
              const monthlyBase = monthlyEquivalentBase(s);
              const showEquiv = s.status === 'active' && (s.currency !== m.base || s.billing_cycle !== 'monthly');
              return `
                <article class="sub-card ${s.status === 'paused' ? 'is-paused' : ''}">
                  <div class="sub-card-top">
                    <div class="sub-identity">
                      ${renderServiceLogo(s.name)}
                      <div class="sub-text">
                        <span class="sub-name">${esc(s.name)}</span>
                        <span class="sub-subline">${esc(s.category)} · ${CYCLES[s.billing_cycle]}</span>
                      </div>
                    </div>
                    ${dueBadge(s)}
                  </div>

                  <div class="sub-card-price">
                    <span class="sub-card-amount">${fmtMoney(s.amount, s.currency)}</span>
                    ${showEquiv
                      ? `<span class="sub-card-converted">${fmtMoney(monthlyBase, m.base)}/mes</span>`
                      : `<span class="sub-card-cycle">${s.status === 'paused' ? 'Pausada' : 'Cobro mensual'}</span>`}
                  </div>

                  <p class="sub-card-note">${esc(s.notes || `Próximo cobro el ${s.next_payment}`)}</p>

                  <div class="sub-card-foot">
                    <span class="sub-card-date">${esc(s.next_payment)}</span>
                    <div class="row-actions">
                      ${s.status === 'active' ? `<button class="action-link" type="button" data-pay="${esc(s.id)}">Pagar</button>` : ''}
                      <button class="action-icon" type="button" data-toggle-pause="${esc(s.id)}" title="${s.status === 'active' ? 'Pausar' : 'Reanudar'}" aria-label="${s.status === 'active' ? 'Pausar' : 'Reanudar'} ${esc(s.name)}">
                        ${s.status === 'active'
                          ? '<svg viewBox="0 0 16 16"><path d="M6 4v8M10 4v8" stroke-linecap="round"/></svg>'
                          : '<svg viewBox="0 0 16 16"><path d="M5.5 3.5 12 8l-6.5 4.5z" stroke-linejoin="round"/></svg>'}
                      </button>
                      <button class="action-icon" type="button" data-edit="${esc(s.id)}" title="Editar" aria-label="Editar ${esc(s.name)}">
                        <svg viewBox="0 0 16 16"><path d="M11.2 2.8a1.4 1.4 0 0 1 2 2L6 12l-2.8.8.8-2.8z" stroke-linejoin="round"/></svg>
                      </button>
                      <button class="action-icon" type="button" data-del="${esc(s.id)}" title="Eliminar" aria-label="Eliminar ${esc(s.name)}">
                        <svg viewBox="0 0 16 16"><path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
                      </button>
                    </div>
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        ` : `
          <div class="panel empty-state">
            <h3>${app.subs.length ? 'Ninguna suscripción coincide con los filtros' : 'Aún no registras suscripciones'}</h3>
            <p>${app.subs.length ? 'Ajusta la búsqueda o limpia los filtros activos para ver la lista completa.' : 'Empieza registrando tus servicios mensuales o anuales.'}</p>
            ${app.subs.length
              ? '<button class="btn btn-sm" type="button" data-action="clear-filters">Limpiar filtros</button>'
              : '<button class="btn btn-primary btn-sm" type="button" data-action="new-sub">Registrar primera suscripción</button>'}
          </div>
        `}
      </section>
    `;
  }

  /* ---------- 3. Vista Análisis, Divisas e Historial ---------- */
  function renderAnalytics(root) {
    const m = computeMetrics();
    const rateUSD = m.base === 'USD' ? 1 : (1 / (app.rates.rates.USD || 0.05));
    const rateEUR = m.base === 'EUR' ? 1 : (1 / (app.rates.rates.EUR || 0.046));
    const rateMXN = m.base === 'MXN' ? 1 : (1 / (app.rates.rates.MXN || 20));

    const pairs = [
      { code: 'USD', label: 'Dólar estadounidense', val: rateUSD },
      { code: 'EUR', label: 'Euro', val: rateEUR },
      { code: 'MXN', label: 'Peso mexicano', val: rateMXN }
    ].filter((p) => p.code !== m.base);

    const totalPaidAll = round2(app.pays.reduce((acc, p) => acc + toBase(p.amount, p.currency), 0));

    root.innerHTML = `
      <div class="title-row">
        <div class="title-block">
          <h1>Análisis y pagos</h1>
          <p class="title-finding">${app.pays.length} pagos históricos suman ${fmtMoney(totalPaidAll, m.base)} · Conversión activa con ${esc(app.rates.source)}</p>
        </div>
        <div class="title-actions">
          <button class="btn" type="button" data-action="refresh-rates">Actualizar divisas</button>
          <button class="btn" type="button" data-action="export-csv">Exportar CSV</button>
        </div>
      </div>

      <div class="grid-12">
        <section class="panel span-6" aria-labelledby="cat-full-heading">
          <div class="panel-head">
            <h2 id="cat-full-heading">Distribución mensual por categoría</h2>
            <span class="panel-meta">${fmtMoney(m.monthlyTotal, m.base)} / mes</span>
          </div>
          <div class="chart-wrap" id="analytics-cat-chart"></div>
        </section>

        <section class="panel span-6" aria-labelledby="rates-heading">
          <div class="panel-head">
            <h2 id="rates-heading">Tipos de cambio en tiempo real</h2>
            <span class="pill ${app.rates.stale ? 'warn' : 'pos'}">${app.rates.stale ? 'Caché offline' : 'En vivo'}</span>
          </div>
          <div class="rates-list">
            ${pairs.map((p) => `
              <div class="rate-row">
                <div>
                  <div class="rate-pair">1 ${p.code} a ${esc(m.base)}</div>
                  <div class="rate-sub">${p.label}</div>
                </div>
                <div class="rate-val">${fmtMoney(p.val, m.base, 2)}</div>
              </div>
            `).join('')}
          </div>
          <div class="currency-breakdown">
            <div class="panel-meta">Compromiso mensual por moneda original</div>
            ${Object.keys(m.byCurrency).length ? Object.entries(m.byCurrency).map(([cur, val]) => `
              <div class="currency-line">
                <span>Facturado en ${esc(cur)}</span>
                <strong>${fmtMoney(val, cur)}${cur !== m.base ? ` (${fmtMoney(toBase(val, cur), m.base)})` : ''}</strong>
              </div>
            `).join('') : '<span class="panel-meta">Sin suscripciones activas.</span>'}
            <span class="panel-meta">Fuente: ${esc(app.rates.source)} · ${fmtShortTime(app.rates.fetched_at)}</span>
          </div>
        </section>
      </div>

      <div class="grid-12">
        <section class="section-block span-12" aria-labelledby="hist-heading">
          <div class="section-head">
            <h2 id="hist-heading">Historial de pagos</h2>
            <span class="panel-meta">${app.pays.length} registros</span>
          </div>
          ${app.pays.length ? `
            <div class="cards-grid-3">
              ${app.pays.slice(0, 40).map((p) => `
                <article class="pay-card">
                  <div class="pay-card-top">
                    <div class="sub-identity">
                      ${renderServiceLogo(p.name || 'S')}
                      <div class="sub-text">
                        <span class="sub-name">${esc(p.name || 'Suscripción eliminada')}</span>
                        <span class="sub-subline">${esc(p.category || 'Otros')}</span>
                      </div>
                    </div>
                    <div style="text-align:right">
                      <span class="amt-primary">${fmtMoney(p.amount, p.currency)}</span>
                      ${p.currency !== m.base ? `<span class="amt-sub">≈ ${fmtMoney(toBase(p.amount, p.currency), m.base)}</span>` : ''}
                    </div>
                  </div>
                  <div class="pay-card-foot">
                    <span class="sub-card-date">Pagado el ${esc(p.paid_at)}</span>
                    <button class="action-icon" type="button" data-del-pay="${esc(p.id)}" title="Eliminar registro" aria-label="Eliminar pago de ${esc(p.name)}">
                      <svg viewBox="0 0 16 16"><path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
                    </button>
                  </div>
                </article>
              `).join('')}
            </div>
          ` : `
            <div class="panel empty-state">
              <h3>Sin pagos registrados todavía</h3>
              <p>Cuando confirmes un cobro con "Registrar pago", el movimiento aparecerá aquí automáticamente.</p>
            </div>
          `}
        </section>
      </div>
    `;

    const catEl = $('#analytics-cat-chart');
    if (catEl && window.Charts) {
      if (m.categories.length) {
        Charts.barList(catEl, m.categories.map((c) => ({ label: `${c.label} (${c.share}%)`, value: c.value })), {
          format: (v) => fmtMoney(v, m.base, 2),
          thin: false
        });
      } else {
        catEl.innerHTML = '<p class="panel-meta">Agrega suscripciones activas para analizar el gasto por categoría.</p>';
      }
    }
  }

  /* ---------- 4. Vista Ajustes y Cuenta (Settings — sin PWA) ---------- */
  function renderSettings(root) {
    const c = app.conn;
    const notifPerm = 'Notification' in window ? Notification.permission : 'unsupported';
    const notifBadge = notifPerm === 'granted'
      ? '<span class="pill pos">Permitidas</span>'
      : notifPerm === 'denied'
        ? '<span class="pill neg">Bloqueadas</span>'
        : '<span class="pill">Sin activar</span>';

    const engineName = c.mode === 'api'
      ? (c.serverDb === 'postgresql' ? 'PostgreSQL en la nube (Persistente)' : 'Servidor Node.js (API)')
      : 'Almacenamiento local (IndexedDB)';

    root.innerHTML = `
      <div class="title-row">
        <div class="title-block">
          <h1>Ajustes y cuenta</h1>
          <p class="title-finding">Perfil de usuario, presupuesto mensual, conexión con servidor y respaldos.</p>
        </div>
      </div>

      <div class="settings-sections">
        <section class="settings-row" aria-labelledby="set-account-h">
          <div class="settings-label">
            <h2 id="set-account-h">Perfil y seguridad</h2>
            <p>Actualiza tu nombre o cambia tu contraseña. Los datos están aislados únicamente para <strong>${esc(app.user.email)}</strong>.</p>
          </div>
          <form class="settings-panel" id="profile-form" novalidate>
            <div class="field">
              <label for="prof-name">Nombre completo</label>
              <input class="input" id="prof-name" name="name" type="text" maxlength="60" value="${esc(app.user.name)}" required>
              <span class="field-msg-error" id="err-prof-name" role="alert"></span>
            </div>
            <div class="field">
              <label for="prof-current-pass">Contraseña actual (solo si deseas cambiarla)</label>
              <div class="input-pass-wrap">
                <input class="input" id="prof-current-pass" name="current_password" type="password" maxlength="128" autocomplete="current-password" placeholder="Ingresa tu contraseña actual">
                <button class="pass-toggle-btn" type="button" data-toggle-pass="prof-current-pass">Ver</button>
              </div>
              <span class="field-msg-error" id="err-prof-current-pass" role="alert"></span>
            </div>
            <div class="field-grid-2">
              <div class="field">
                <label for="prof-new-pass">Nueva contraseña</label>
                <div class="input-pass-wrap">
                  <input class="input" id="prof-new-pass" name="new_password" type="password" maxlength="128" autocomplete="new-password" placeholder="Opcional (8+ chars)">
                  <button class="pass-toggle-btn" type="button" data-toggle-pass="prof-new-pass">Ver</button>
                </div>
                <span class="field-msg-error" id="err-prof-new-pass" role="alert"></span>
              </div>
              <div class="field">
                <label for="prof-confirm-pass">Confirmar nueva contraseña</label>
                <div class="input-pass-wrap">
                  <input class="input" id="prof-confirm-pass" name="confirm_new_password" type="password" maxlength="128" autocomplete="new-password" placeholder="Repite la nueva">
                  <button class="pass-toggle-btn" type="button" data-toggle-pass="prof-confirm-pass">Ver</button>
                </div>
                <span class="field-msg-error" id="err-prof-confirm-pass" role="alert"></span>
              </div>
            </div>
            <div class="pass-rules" id="prof-pass-rules" aria-live="polite">
              <span class="pass-rule" data-rule="len">8+ caracteres</span>
              <span class="pass-rule" data-rule="upper">1 mayúscula</span>
              <span class="pass-rule" data-rule="lower">1 minúscula</span>
              <span class="pass-rule" data-rule="digit">1 número</span>
            </div>
            <div class="form-alert-error" id="prof-form-error" role="alert" hidden></div>
            <div class="settings-actions">
              <button class="btn btn-primary" id="prof-submit-btn" type="submit">Actualizar perfil</button>
              <button class="btn btn-danger" type="button" data-action="logout">Cerrar sesión</button>
            </div>
          </form>
        </section>

        <section class="settings-row" aria-labelledby="set-budget-h">
          <div class="settings-label">
            <h2 id="set-budget-h">Presupuesto y moneda base</h2>
            <p>Unifica todas tus suscripciones en MXN, USD o EUR usando tipos de cambio y define un tope mensual.</p>
          </div>
          <form class="settings-panel" id="settings-form" novalidate>
            <div class="field-grid-2">
              <div class="field">
                <label for="s-currency">Moneda base</label>
                <select class="select" id="s-currency" name="base_currency">
                  <option value="MXN" ${app.settings.base_currency === 'MXN' ? 'selected' : ''}>MXN · Peso mexicano</option>
                  <option value="USD" ${app.settings.base_currency === 'USD' ? 'selected' : ''}>USD · Dólar</option>
                  <option value="EUR" ${app.settings.base_currency === 'EUR' ? 'selected' : ''}>EUR · Euro</option>
                </select>
                <span class="field-msg-error" id="err-s-currency" role="alert"></span>
              </div>
              <div class="field">
                <label for="s-budget">Presupuesto mensual límite</label>
                <input class="input num" id="s-budget" name="monthly_budget" type="text" inputmode="decimal" maxlength="12" value="${Number(app.settings.monthly_budget) || 0}">
                <span class="field-hint">Solo números positivos (0 = sin límite).</span>
                <span class="field-msg-error" id="err-s-budget" role="alert"></span>
              </div>
            </div>
            <div class="field">
              <label for="s-alert">Anticipación para marcar "próximo cobro" (días)</label>
              <input class="input num" id="s-alert" name="alert_days" type="text" inputmode="numeric" maxlength="2" value="${Number(app.settings.alert_days) || 5}">
              <span class="field-hint">Número entero entre 1 y 30 días.</span>
              <span class="field-msg-error" id="err-s-alert" role="alert"></span>
            </div>
            <div class="form-alert-error" id="settings-form-error" role="alert" hidden></div>
            <div class="settings-actions">
              <button class="btn btn-primary" id="settings-submit-btn" type="submit">Guardar preferencias</button>
            </div>
          </form>
        </section>

        <section class="settings-row" aria-labelledby="set-notif-h">
          <div class="settings-label">
            <h2 id="set-notif-h">Recordatorios y resumen</h2>
            <p>Activa avisos locales cuando existan cargos próximos o comparte un resumen de tus gastos.</p>
          </div>
          <div class="settings-panel">
            <div class="switch-row">
              <div class="switch-copy">
                <strong>Notificaciones locales ${notifBadge}</strong>
                <p>Muestra un aviso cuando existan cargos dentro de tu ventana de alerta.</p>
              </div>
              <button class="toggle" id="notif-toggle" type="button" role="switch" aria-checked="${app.settings.notifications_enabled && notifPerm === 'granted'}" aria-label="Activar notificaciones locales"></button>
            </div>
            <div class="settings-actions">
              <button class="btn btn-sm" type="button" data-action="test-notif">Probar notificación</button>
              <button class="btn btn-sm" type="button" data-action="share-summary">Compartir resumen</button>
            </div>
          </div>
        </section>

        <section class="settings-row" aria-labelledby="set-data-h">
          <div class="settings-label">
            <h2 id="set-data-h">Servidor, almacenamiento y respaldos</h2>
            <p>Conecta opcionalmente tu propio servidor Node.js + SQLite para sincronizar tu cuenta entre dispositivos o trabaja 100% local en el APK.</p>
          </div>
          <div class="settings-panel">
            <div class="diag-grid">
              <div class="diag-item">
                <span>Cuenta activa</span>
                <strong>${esc(app.user.email)}</strong>
              </div>
              <div class="diag-item">
                <span>Motor de datos</span>
                <strong>${esc(engineName)}</strong>
              </div>
              <div class="diag-item">
                <span>Conectividad</span>
                <strong>${c.online ? 'En línea' : 'Sin conexión (Local)'}</strong>
              </div>
              <div class="diag-item">
                <span>Cola pendiente</span>
                <strong>${c.pendingCount} pendiente${c.pendingCount === 1 ? '' : 's'}</strong>
              </div>
            </div>

            <form id="server-settings-form" novalidate style="display:grid;gap:10px;padding-top:8px;border-top:1px solid var(--rule);">
              <div class="field">
                <label for="s-api-url">URL del servidor remoto (opcional)</label>
                <input class="input" id="s-api-url" name="api_url" type="url" maxlength="200" value="${esc(API.getServerUrl())}" placeholder="Ej. https://tu-app.onrender.com (vacío = solo local)">
                <span class="field-msg-error" id="err-s-api-url" role="alert"></span>
              </div>
              <div class="settings-actions">
                <button class="btn btn-sm" type="submit">Guardar servidor</button>
                <button class="btn btn-sm" type="button" data-action="sync-now">Sincronizar ahora</button>
                <button class="btn btn-sm" type="button" data-action="export-json">Respaldar JSON</button>
                <button class="btn btn-sm" type="button" data-action="export-csv">Exportar CSV</button>
                <button class="btn btn-sm" type="button" data-action="seed-sample">Cargar ejemplo</button>
                <button class="btn btn-sm btn-danger btn-hold" id="hold-reset-btn" type="button">
                  <span>Mantener para vaciar datos</span>
                  <span class="btn-hold-fill" aria-hidden="true">Vaciando…</span>
                </button>
              </div>
            </form>
          </div>
        </section>
      </div>
    `;

    bindHoldToReset();
  }

  /* ==================== Patrón Hold-to-delete ==================== */
  function bindHoldToReset() {
    const btn = $('#hold-reset-btn');
    if (!btn) return;
    let holdTimer = null;

    const startHold = () => {
      if (holdTimer) return;
      btn.classList.add('is-holding');
      holdTimer = setTimeout(async () => {
        holdTimer = null;
        btn.classList.remove('is-holding');
        try {
          const snap = await API.resetAll();
          app.subs = snap.subscriptions;
          app.pays = snap.payments;
          render();
          toast('Se vaciaron las suscripciones y el historial de tu cuenta.');
        } catch (err) {
          Err.handle('resetAll', err, { fallback: 'No se pudieron vaciar los datos.' });
        }
      }, 1500);
    };

    const cancelHold = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      btn.classList.remove('is-holding');
    };

    btn.addEventListener('pointerdown', startHold);
    btn.addEventListener('pointerup', cancelHold);
    btn.addEventListener('pointerleave', cancelHold);
    btn.addEventListener('pointercancel', cancelHold);
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') startHold();
    });
    btn.addEventListener('keyup', cancelHold);
  }

  /* ==================== Modal de suscripción ==================== */
  const PLACEHOLDER_LOGO_SVG = `<svg viewBox="0 0 24 24" style="width:16px;height:16px" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/></svg>`;
  const CUSTOM_LOGO_SVG = `<svg viewBox="0 0 24 24" style="width:15px;height:15px" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;

  function updateModalLogoPreview(nameOrBrand) {
    const box = $('#f-logo-preview');
    if (!box) return;
    const svg = Catalog && Catalog.getLogoSVG(nameOrBrand);
    box.innerHTML = svg || PLACEHOLDER_LOGO_SVG;
  }

  function updateNotesCounter() {
    const el = $('#f-notes');
    const counter = $('#f-notes-count');
    if (el && counter) counter.textContent = `${el.value.length}/200`;
  }

  function setServiceMenuOpen(open) {
    const menu = $('#service-select-menu');
    const trigger = $('#service-select-trigger');
    if (!menu || !trigger) return;
    menu.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) {
      renderServiceMenuOptions($('#f-service-filter')?.value || '');
      setTimeout(() => $('#f-service-filter')?.focus(), 20);
    }
  }

  function renderServiceMenuOptions(query = '') {
    const list = $('#service-menu-list');
    if (!list || !Catalog) return;
    const q = String(query || '').trim().toLowerCase();
    const selectedId = $('#f-service-select')?.value || '';
    const groups = Catalog.groupedByCategory();

    let html = '';
    let matchCount = 0;

    for (const [cat, items] of groups) {
      const filtered = q
        ? items.filter((s) => `${s.name} ${cat} ${s.brand}`.toLowerCase().includes(q))
        : items;
      if (!filtered.length) continue;
      matchCount += filtered.length;
      html += `<div class="service-group-title">${esc(cat)}</div>`;
      html += filtered.map((s) => {
        const logo = Catalog.getLogoSVG(s.brand) || PLACEHOLDER_LOGO_SVG;
        return `
          <button class="service-opt" type="button" role="option" data-service-option="${esc(s.id)}" aria-selected="${selectedId === s.id}">
            <span class="service-opt-logo" aria-hidden="true">${logo}</span>
            <span class="service-opt-name">${esc(s.name)}</span>
            <span class="service-opt-price">${fmtMoney(s.amount, s.currency, 0)}/${CYCLE_SHORT[s.billing_cycle] || 'mes'}</span>
          </button>
        `;
      }).join('');
    }

    if (matchCount === 0 && q) {
      html += `<div class="service-empty">No se encontró "${esc(query)}" en el catálogo.</div>`;
    }

    html += `
      <div class="service-group-title">Personalizado</div>
      <button class="service-opt" type="button" role="option" data-service-option="__custom__" aria-selected="${selectedId === '__custom__'}">
        <span class="service-opt-logo" aria-hidden="true">${CUSTOM_LOGO_SVG}</span>
        <span class="service-opt-name">Otro servicio no listado…</span>
        <span class="service-opt-price">Manual</span>
      </button>
    `;

    list.innerHTML = html;
  }

  function applyServiceSelection(val, { autofill = true } = {}) {
    const form = $('#sub-form');
    const hidden = $('#f-service-select');
    const labelEl = $('#f-service-label');
    const customWrap = $('#custom-name-wrap');
    const hint = $('#f-service-hint');
    V.setFieldError($('#service-select-trigger'), $('#err-f-service'), '');

    hidden.value = val;

    if (val === '__custom__') {
      labelEl.textContent = 'Otro servicio no listado…';
      labelEl.classList.remove('is-placeholder');
      customWrap.hidden = false;
      if (autofill) form.elements.name.value = '';
      updateModalLogoPreview(form.elements.name.value || '');
      hint.textContent = 'Escribe el nombre exacto del servicio personalizado.';
      setServiceMenuOpen(false);
      if (autofill) setTimeout(() => $('#f-name')?.focus(), 30);
      return;
    }

    const preset = Catalog && Catalog.findById(val);
    if (preset) {
      labelEl.textContent = preset.name;
      labelEl.classList.remove('is-placeholder');
      customWrap.hidden = true;
      form.elements.name.value = preset.name;
      V.setFieldError($('#f-name'), $('#err-f-name'), '');
      if (autofill) {
        form.elements.category.value = preset.category;
        form.elements.currency.value = preset.currency;
        form.elements.billing_cycle.value = preset.billing_cycle;
        if (!app.editingId || !form.elements.amount.value) {
          form.elements.amount.value = String(preset.amount);
          V.setFieldError($('#f-amount'), $('#err-f-amount'), '');
        }
      }
      updateModalLogoPreview(preset.brand);
      hint.textContent = `Prellenado para ${preset.name} (${fmtMoney(preset.amount, preset.currency)}). Puedes ajustar el monto si tu plan difiere.`;
      setServiceMenuOpen(false);
    } else {
      labelEl.textContent = 'Selecciona un servicio…';
      labelEl.classList.add('is-placeholder');
      customWrap.hidden = true;
      updateModalLogoPreview('');
      hint.textContent = 'Al elegir un servicio se completan categoría, moneda y monto de referencia para evitar errores.';
    }
  }

  function openSubModal(sub = null) {
    app.editingId = sub ? sub.id : null;
    const dlg = $('#sub-dialog');
    const form = $('#sub-form');
    const filterInput = $('#f-service-filter');

    $('#dialog-title').textContent = sub ? 'Editar suscripción' : 'Nueva suscripción';
    $('#dialog-submit').textContent = sub ? 'Guardar cambios' : 'Guardar suscripción';
    V.clearFormErrors(form);

    form.reset();
    if (filterInput) filterInput.value = '';
    setServiceMenuOpen(false);

    const nowYear = new Date().getFullYear();
    const dateInput = $('#f-date');
    if (dateInput) {
      dateInput.min = `${nowYear - 2}-01-01`;
      dateInput.max = `${nowYear + 5}-12-31`;
    }

    const defaults = sub || {
      name: '',
      amount: '',
      currency: app.settings.base_currency || 'MXN',
      billing_cycle: 'monthly',
      next_payment: API.todayISO(),
      category: 'Streaming',
      status: 'active',
      notes: ''
    };
    ['name', 'amount', 'currency', 'billing_cycle', 'next_payment', 'category', 'status', 'notes'].forEach((k) => {
      if (form.elements[k]) form.elements[k].value = defaults[k] ?? '';
    });

    updateNotesCounter();
    renderServiceMenuOptions('');

    if (sub) {
      const match = Catalog && Catalog.findByName(sub.name);
      if (match) {
        applyServiceSelection(match.id, { autofill: false });
        $('#f-service-hint').textContent = 'Servicio del catálogo verificado. Puedes ajustar el monto o fecha de tu plan.';
      } else {
        applyServiceSelection('__custom__', { autofill: false });
        updateModalLogoPreview(sub.name);
      }
    } else {
      applyServiceSelection('', { autofill: false });
    }

    dlg.showModal();
    setTimeout(() => $('#service-select-trigger')?.focus(), 40);
  }

  function closeSubModal() {
    setServiceMenuOpen(false);
    const dlg = $('#sub-dialog');
    if (dlg && dlg.open) dlg.close();
  }

  /* ==================== Drawer móvil ==================== */
  function setDrawerOpen(open) {
    const sidebar = $('#sidebar');
    const backdrop = $('#drawer-backdrop');
    const btn = $('#mobile-menu-btn');
    if (!sidebar || !backdrop || !btn) return;
    sidebar.classList.toggle('is-open', open);
    backdrop.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', String(open));
  }

  /* ==================== Exportación y utilidades ==================== */
  function downloadBlob(content, filename, mime) {
    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      Err.handle('downloadBlob', err, { fallback: 'No se pudo descargar el archivo en este dispositivo.' });
    }
  }

  function exportCSV() {
    if (!app.subs.length) {
      toast('No tienes suscripciones para exportar.', { isError: true });
      return;
    }
    const header = 'Nombre,Categoría,Monto,Moneda,Frecuencia,Próximo cobro,Estado,Notas';
    const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = app.subs.map((s) => [
      s.name, s.category, s.amount, s.currency, s.billing_cycle, s.next_payment, s.status, s.notes || ''
    ].map(csvEsc).join(','));
    downloadBlob('\uFEFF' + [header, ...rows].join('\r\n'), `recurrente-${API.todayISO()}.csv`, 'text/csv;charset=utf-8');
    toast('Archivo CSV descargado.');
  }

  function exportJSON() {
    const payload = JSON.stringify({
      exported_at: new Date().toISOString(),
      user: app.user ? { name: app.user.name, email: app.user.email } : null,
      settings: app.settings,
      subscriptions: app.subs,
      payments: app.pays
    }, null, 2);
    downloadBlob(payload, `recurrente-respaldo-${API.todayISO()}.json`, 'application/json;charset=utf-8');
    toast('Respaldo JSON descargado.');
  }

  async function toggleNotifications() {
    try {
      if (!('Notification' in window)) {
        toast('Las notificaciones del sistema no están disponibles en este visor.');
        return;
      }
      if (Notification.permission === 'denied') {
        toast('Las notificaciones están bloqueadas en los permisos de la aplicación.', { isError: true });
        return;
      }
      if (Notification.permission !== 'granted') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          toast('Permiso de notificaciones no concedido.');
          render();
          return;
        }
      }
      const nextEnabled = !app.settings.notifications_enabled;
      const res = await API.saveSettings({ ...app.settings, notifications_enabled: nextEnabled });
      app.settings = res.data;
      render();
      toast(nextEnabled ? 'Recordatorios activados.' : 'Recordatorios desactivados.');
    } catch (err) {
      Err.handle('toggleNotifications', err, { fallback: 'No se pudo cambiar la configuración de notificaciones.' });
    }
  }

  async function sendTestNotification() {
    try {
      const m = computeMetrics();
      const body = m.upcoming7.length
        ? `Tienes ${m.upcoming7.length} cobro(s) en los próximos 7 días por ${fmtMoney(m.upcoming7Total, m.base)}.`
        : `Tu gasto mensual estimado es de ${fmtMoney(m.monthlyTotal, m.base)}.`;
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('Recurrente · Recordatorio de cobros', { body, icon: 'icon-192.png' });
        toast('Notificación de prueba enviada.');
        return;
      }
      if ('Notification' in window && Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm === 'granted') {
          new Notification('Recurrente · Recordatorio de cobros', { body, icon: 'icon-192.png' });
          toast('Notificación de prueba enviada.');
          return;
        }
      }
      toast(body, { duration: 4800 });
    } catch (err) {
      Err.handle('sendTestNotification', err, { fallback: 'No se pudo mostrar la notificación de prueba.' });
    }
  }

  async function shareSummary() {
    try {
      const m = computeMetrics();
      const text = `Recurrente · ${m.active.length} suscripciones activas · Gasto mensual: ${fmtMoney(m.monthlyTotal, m.base)} (${fmtMoney(m.annualTotal, m.base)}/año).`;
      if (navigator.share) {
        await navigator.share({ title: 'Resumen de suscripciones · Recurrente', text });
        return;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toast('Resumen copiado al portapapeles.');
        return;
      }
      toast(text, { duration: 5000 });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      Err.handle('shareSummary', err, { fallback: 'No se pudo compartir el resumen.' });
    }
  }

  /* ==================== Bloqueos y validación en tiempo real por campo ==================== */
  document.addEventListener('keydown', (e) => {
    const id = e.target?.id;
    if (id === 'f-amount' || id === 's-budget') {
      V.guardNumericKeydown(e, { allowDecimal: true });
    } else if (id === 's-alert') {
      V.guardNumericKeydown(e, { allowDecimal: false });
    } else if (e.key === 'Escape') {
      const menu = $('#service-select-menu');
      if (menu && !menu.hidden) {
        e.preventDefault();
        setServiceMenuOpen(false);
        $('#service-select-trigger')?.focus();
      }
    }
  });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || !el.id) return;

    if (el.id === 'f-amount') {
      const clean = V.sanitizeDecimal(el.value, { maxDecimals: 2, maxIntDigits: 6 });
      if (el.value !== clean) el.value = clean;
      if (clean !== '') {
        const r = V.validatePrice(clean, { allowZero: false, min: 0.01, max: 999999.99, label: 'El monto' });
        V.setFieldError(el, $('#err-f-amount'), r.ok ? '' : r.error);
      } else {
        V.setFieldError(el, $('#err-f-amount'), '');
      }
    } else if (el.id === 's-budget') {
      const clean = V.sanitizeDecimal(el.value, { maxDecimals: 2, maxIntDigits: 8 });
      if (el.value !== clean) el.value = clean;
      const r = V.validatePrice(clean, { allowZero: true, max: 10000000, label: 'El presupuesto' });
      V.setFieldError(el, $('#err-s-budget'), r.ok ? '' : r.error);
    } else if (el.id === 's-alert') {
      const clean = V.sanitizeInteger(el.value, { maxDigits: 2 });
      if (el.value !== clean) el.value = clean;
      const r = V.validateAlertDays(clean);
      V.setFieldError(el, $('#err-s-alert'), r.ok ? '' : r.error);
    } else if (el.id === 'reg-name' || el.id === 'prof-name') {
      const clean = V.sanitizePersonName(el.value);
      if (el.value !== clean) el.value = clean;
      const errId = el.id === 'reg-name' ? '#err-reg-name' : '#err-prof-name';
      if (clean.trim()) {
        const r = V.validatePersonName(clean);
        V.setFieldError(el, $(errId), r.ok ? '' : r.error);
      } else {
        V.setFieldError(el, $(errId), '');
      }
    } else if (el.id === 'login-email' || el.id === 'reg-email') {
      const clean = V.sanitizeEmail(el.value);
      if (el.value !== clean) el.value = clean;
      const errId = el.id === 'login-email' ? '#err-login-email' : '#err-reg-email';
      V.setFieldError(el, $(errId), '');
    } else if (el.id === 'reg-password') {
      updatePasswordChecklist('#reg-pass-rules', el.value);
      V.setFieldError(el, $('#err-reg-password'), '');
      const conf = $('#reg-password-confirm');
      if (conf && conf.value) {
        const rc = V.validatePasswordConfirm(el.value, conf.value);
        V.setFieldError(conf, $('#err-reg-password-confirm'), rc.ok ? '' : rc.error);
      }
    } else if (el.id === 'reg-password-confirm') {
      const rc = V.validatePasswordConfirm($('#reg-password')?.value, el.value);
      V.setFieldError(el, $('#err-reg-password-confirm'), rc.ok ? '' : rc.error);
    } else if (el.id === 'prof-new-pass') {
      updatePasswordChecklist('#prof-pass-rules', el.value);
      V.setFieldError(el, $('#err-prof-new-pass'), '');
    } else if (el.id === 'prof-confirm-pass') {
      const rc = V.validatePasswordConfirm($('#prof-new-pass')?.value, el.value);
      V.setFieldError(el, $('#err-prof-confirm-pass'), rc.ok ? '' : rc.error);
    } else if (el.id === 'f-name') {
      const clean = V.sanitizeServiceName(el.value);
      if (el.value !== clean) el.value = clean;
      updateModalLogoPreview(clean);
      if (clean.trim()) {
        const r = V.validateServiceName(clean);
        V.setFieldError(el, $('#err-f-name'), r.ok ? '' : r.error);
      } else {
        V.setFieldError(el, $('#err-f-name'), '');
      }
    } else if (el.id === 'f-notes') {
      const clean = V.sanitizeFreeText(el.value, 200);
      if (el.value !== clean) el.value = clean;
      updateNotesCounter();
      const r = V.validateNotes(clean);
      V.setFieldError(el, $('#err-f-notes'), r.ok ? '' : r.error);
    } else if (el.id === 'f-service-filter') {
      const clean = V.sanitizeFreeText(el.value, 60);
      if (el.value !== clean) el.value = clean;
      renderServiceMenuOptions(clean);
    } else if (el.id === 'filter-search') {
      const clean = V.sanitizeFreeText(el.value, 80);
      if (el.value !== clean) el.value = clean;
      app.filters.q = clean;
      const pos = el.selectionStart;
      render();
      const nextEl = $('#filter-search');
      if (nextEl) {
        nextEl.focus();
        nextEl.setSelectionRange(pos, pos);
      }
    }
  });

  // Validación contextual al salir del campo (blur)
  document.addEventListener('blur', (e) => {
    const el = e.target;
    if (!el || !el.id) return;
    if (el.id === 'login-email') {
      const r = V.validateEmail(el.value);
      V.setFieldError(el, $('#err-login-email'), r.ok ? '' : r.error);
    } else if (el.id === 'reg-email') {
      const r = V.validateEmail(el.value);
      V.setFieldError(el, $('#err-reg-email'), r.ok ? '' : r.error);
    } else if (el.id === 'reg-name') {
      const r = V.validatePersonName(el.value);
      V.setFieldError(el, $('#err-reg-name'), r.ok ? '' : r.error);
    } else if (el.id === 'f-amount') {
      const r = V.validatePrice(el.value, { allowZero: false, min: 0.01, max: 999999.99, label: 'El monto' });
      V.setFieldError(el, $('#err-f-amount'), r.ok ? '' : r.error);
    } else if (el.id === 'f-date') {
      const r = V.validateISODate(el.value);
      V.setFieldError(el, $('#err-f-date'), r.ok ? '' : r.error);
    } else if (el.id === 'f-name' && $('#f-service-select')?.value === '__custom__') {
      const r = V.validateServiceName(el.value);
      V.setFieldError(el, $('#err-f-name'), r.ok ? '' : r.error);
    }
  }, true);

  /* ==================== Eventos de clic ==================== */
  document.addEventListener('click', async (e) => {
    const target = e.target.closest('button');
    if (!target) {
      const menu = $('#service-select-menu');
      if (menu && !menu.hidden && !e.target.closest('#service-dropdown')) {
        setServiceMenuOpen(false);
      }
      return;
    }

    if (target.dataset.authTab) {
      setAuthTab(target.dataset.authTab);
      return;
    }

    if (target.dataset.togglePass) {
      const inp = document.getElementById(target.dataset.togglePass);
      if (inp) {
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        target.textContent = show ? 'Ocultar' : 'Ver';
      }
      return;
    }

    if (target.id === 'auth-server-toggle') {
      const box = $('#auth-server-form');
      if (box) {
        box.hidden = !box.hidden;
        if (!box.hidden) {
          $('#auth-api-url').value = API.getServerUrl();
          $('#auth-api-url').focus();
        }
      }
      return;
    }

    if (target.id === 'auth-server-clear') {
      try {
        await API.setServerUrl('');
        $('#auth-api-url').value = '';
        V.setFieldError($('#auth-api-url'), $('#err-auth-api-url'), '');
        updateAuthConnectionBadge();
        toast('Configurado para operar localmente en este dispositivo.');
      } catch (err) {
        Err.handle('clearServer', err);
      }
      return;
    }

    if (target.id === 'logout-btn' || target.dataset.action === 'logout') {
      try {
        await API.logout();
        showAuthScreen();
        toast('Sesión cerrada correctamente.');
      } catch (err) {
        Err.handle('logout', err, { fallback: 'No se pudo cerrar sesión correctamente.' });
      }
      return;
    }

    if (target.id === 'mobile-menu-btn') {
      setDrawerOpen(!$('#sidebar').classList.contains('is-open'));
      return;
    }

    if (target.id === 'mobile-add-btn' || target.dataset.action === 'new-sub') {
      openSubModal();
      return;
    }

    if (target.dataset.view) {
      app.view = target.dataset.view;
      setDrawerOpen(false);
      render();
      return;
    }

    if (target.dataset.viewJump) {
      app.view = target.dataset.viewJump;
      render();
      return;
    }

    if (target.dataset.kpiTab) {
      app.overviewTab = target.dataset.kpiTab;
      render();
      return;
    }

    if (target.dataset.filterStatus) {
      app.filters.status = target.dataset.filterStatus;
      render();
      return;
    }

    if (target.dataset.action === 'clear-filters') {
      app.filters = { q: '', status: 'all', category: 'all', sort: 'next_payment' };
      render();
      return;
    }

    if (target.dataset.edit) {
      const sub = app.subs.find((s) => s.id === target.dataset.edit);
      if (sub) openSubModal(sub);
      return;
    }

    if (target.dataset.pay) {
      const sub = app.subs.find((s) => s.id === target.dataset.pay);
      if (!sub) return;
      target.disabled = true;
      try {
        const res = await API.paySubscription(sub);
        app.subs = await Store.getAllSubscriptions();
        app.pays = await Store.getAllPayments();
        render();
        toast(
          res.queued
            ? `Pago de ${sub.name} guardado localmente (pendiente de sincronizar).`
            : `Pago de ${sub.name} registrado. Próximo cobro: ${res.subscription.next_payment}.`
        );
      } catch (err) {
        Err.handle('paySubscription', err, { fallback: 'No se pudo registrar el pago.' });
      } finally {
        target.disabled = false;
      }
      return;
    }

    if (target.dataset.togglePause) {
      const sub = app.subs.find((s) => s.id === target.dataset.togglePause);
      if (!sub) return;
      target.disabled = true;
      try {
        const nextStatus = sub.status === 'active' ? 'paused' : 'active';
        const res = await API.saveSubscription({ ...sub, status: nextStatus });
        app.subs = await Store.getAllSubscriptions();
        render();
        toast(nextStatus === 'paused' ? `${sub.name} pausada.` : `${sub.name} reactivada.${res.queued ? ' (Pendiente)' : ''}`);
      } catch (err) {
        Err.handle('togglePause', err, { fallback: 'No se pudo cambiar el estado de la suscripción.' });
      } finally {
        target.disabled = false;
      }
      return;
    }

    if (target.dataset.del) {
      const sub = app.subs.find((s) => s.id === target.dataset.del);
      if (!sub) return;
      const backup = { ...sub };
      try {
        await API.deleteSubscription(sub.id);
        app.subs = await Store.getAllSubscriptions();
        app.pays = await Store.getAllPayments();
        render();
        toast(`${sub.name} eliminada.`, {
          actionLabel: 'Deshacer',
          duration: 5000,
          onAction: async () => {
            try {
              await API.saveSubscription(backup);
              app.subs = await Store.getAllSubscriptions();
              render();
              toast(`${backup.name} restaurada.`);
            } catch (err) {
              Err.handle('undoDelete', err, { fallback: 'No se pudo restaurar la suscripción.' });
            }
          }
        });
      } catch (err) {
        Err.handle('deleteSubscription', err, { fallback: 'No se pudo eliminar la suscripción.' });
      }
      return;
    }

    if (target.dataset.delPay) {
      try {
        await API.deletePayment(target.dataset.delPay);
        app.pays = await Store.getAllPayments();
        render();
        toast('Registro de pago eliminado.');
      } catch (err) {
        Err.handle('deletePayment', err, { fallback: 'No se pudo eliminar el registro de pago.' });
      }
      return;
    }

    if (target.dataset.action === 'export-csv') {
      exportCSV();
      return;
    }

    if (target.dataset.action === 'export-json') {
      exportJSON();
      return;
    }

    if (target.dataset.action === 'refresh-rates') {
      try {
        toast('Consultando tipos de cambio…');
        app.rates = await API.fetchExchangeRates(app.settings.base_currency, true);
        render();
        toast(`Tasas actualizadas (${app.rates.source}).`);
      } catch (err) {
        Err.handle('refreshRates', err, { fallback: 'No se pudieron actualizar las divisas.' });
      }
      return;
    }

    if (target.dataset.action === 'sync-now' || target.id === 'sidebar-sync-btn') {
      try {
        const res = await API.syncPending();
        if (res.offline) return toast('Sin conexión. Se sincronizará al volver internet.');
        if (res.localOnly) return toast('Operando en modo local sin servidor remoto configurado.');
        if (res.error) return toast(res.error, { isError: true });
        app.subs = await Store.getAllSubscriptions();
        app.pays = await Store.getAllPayments();
        app.settings = await Store.getSettings();
        render();
        toast(res.synced > 0 ? `${res.synced} cambio(s) sincronizados.` : 'Todo está sincronizado.');
      } catch (err) {
        Err.handle('syncNow', err, { fallback: 'Error durante la sincronización.' });
      }
      return;
    }

    if (target.dataset.action === 'seed-sample') {
      try {
        const snap = await API.seedSample();
        app.subs = snap.subscriptions;
        app.pays = snap.payments;
        app.settings = snap.settings;
        render();
        toast('Datos de ejemplo cargados en tu cuenta.');
      } catch (err) {
        Err.handle('seedSample', err, { fallback: 'No se pudieron cargar los datos de ejemplo.' });
      }
      return;
    }

    if (target.id === 'notif-toggle') {
      await toggleNotifications();
      return;
    }

    if (target.dataset.action === 'test-notif') {
      await sendTestNotification();
      return;
    }

    if (target.dataset.action === 'share-summary') {
      await shareSummary();
      return;
    }

    if (target.id === 'service-select-trigger') {
      const isOpen = !$('#service-select-menu').hidden;
      setServiceMenuOpen(!isOpen);
      return;
    }

    if (target.dataset.serviceOption) {
      applyServiceSelection(target.dataset.serviceOption, { autofill: true });
      return;
    }

    if (target.id === 'dialog-close' || target.id === 'dialog-cancel') {
      closeSubModal();
    }
  });

  $('#drawer-backdrop').addEventListener('click', () => setDrawerOpen(false));

  document.addEventListener('change', async (e) => {
    if (e.target.id === 'filter-category') {
      app.filters.category = e.target.value;
      render();
    } else if (e.target.id === 'filter-sort') {
      app.filters.sort = e.target.value;
      render();
    } else if (e.target.id === 'currency-switcher') {
      const base = e.target.value;
      if (!V.VALID_CURRENCIES.has(base)) return;
      try {
        const res = await API.saveSettings({ ...app.settings, base_currency: base });
        app.settings = res.data;
        app.rates = await API.fetchExchangeRates(base, false);
        render();
        toast(`Moneda base cambiada a ${base}.`);
      } catch (err) {
        Err.handle('currencySwitch', err, { fallback: 'No se pudo cambiar la moneda base.' });
      }
    }
  });

  /* ==================== Envío de Formularios con Validación Completa ==================== */

  // 1. Login
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    V.clearFormErrors(form);

    const emailEl = $('#login-email');
    const passEl = $('#login-password');
    const alertEl = $('#login-form-error');
    const btn = $('#login-submit-btn');

    const eRes = V.validateEmail(emailEl.value);
    const pRes = V.validatePassword(passEl.value, { isLogin: true });

    let firstInvalid = null;
    if (!eRes.ok) { V.setFieldError(emailEl, $('#err-login-email'), eRes.error); firstInvalid = firstInvalid || emailEl; }
    if (!pRes.ok) { V.setFieldError(passEl, $('#err-login-password'), pRes.error); firstInvalid = firstInvalid || passEl; }
    if (firstInvalid) { firstInvalid.focus(); return; }

    setButtonLoading(btn, true, 'Iniciando sesión…');
    try {
      const { user } = await API.login({ email: eRes.value, password: pRes.value });
      form.reset();
      await enterAuthenticatedSession(user);
      toast(`Bienvenido, ${user.name}.`);
    } catch (err) {
      const msg = Err.formatUserMessage(err, 'No se pudo iniciar sesión.');
      alertEl.textContent = msg;
      alertEl.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // 2. Registro
  $('#register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    V.clearFormErrors(form);

    const nameEl = $('#reg-name');
    const emailEl = $('#reg-email');
    const passEl = $('#reg-password');
    const confEl = $('#reg-password-confirm');
    const alertEl = $('#reg-form-error');
    const btn = $('#reg-submit-btn');

    const nRes = V.validatePersonName(nameEl.value);
    const eRes = V.validateEmail(emailEl.value);
    const pRes = V.validatePassword(passEl.value, { isLogin: false });
    const cRes = V.validatePasswordConfirm(passEl.value, confEl.value);

    let firstInvalid = null;
    if (!nRes.ok) { V.setFieldError(nameEl, $('#err-reg-name'), nRes.error); firstInvalid = firstInvalid || nameEl; }
    if (!eRes.ok) { V.setFieldError(emailEl, $('#err-reg-email'), eRes.error); firstInvalid = firstInvalid || emailEl; }
    if (!pRes.ok) { V.setFieldError(passEl, $('#err-reg-password'), pRes.error); firstInvalid = firstInvalid || passEl; }
    if (!cRes.ok) { V.setFieldError(confEl, $('#err-reg-password-confirm'), cRes.error); firstInvalid = firstInvalid || confEl; }
    if (firstInvalid) { firstInvalid.focus(); return; }

    setButtonLoading(btn, true, 'Creando cuenta…');
    try {
      const { user } = await API.register({
        name: nRes.value,
        email: eRes.value,
        password: pRes.value,
        confirm_password: cRes.value
      });
      form.reset();
      updatePasswordChecklist('#reg-pass-rules', '');
      await enterAuthenticatedSession(user);
      toast(`Cuenta creada. ¡Bienvenido, ${user.name}!`);
    } catch (err) {
      const msg = Err.formatUserMessage(err, 'No se pudo crear la cuenta.');
      if (err.field === 'email') V.setFieldError(emailEl, $('#err-reg-email'), msg);
      alertEl.textContent = msg;
      alertEl.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // 3. Configurar servidor remoto desde pantalla de Login
  $('#auth-server-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#auth-api-url');
    const res = V.validateServerUrl(input.value);
    if (!res.ok) {
      V.setFieldError(input, $('#err-auth-api-url'), res.error);
      input.focus();
      return;
    }
    V.setFieldError(input, $('#err-auth-api-url'), '');
    try {
      const mode = await API.setServerUrl(res.value);
      updateAuthConnectionBadge();
      if (!res.value) {
        toast('Modo local en dispositivo activado.');
      } else if (mode === 'api') {
        toast('Conexión con el servidor verificada correctamente.');
      } else {
        toast('URL guardada, pero el servidor no respondió ahora. Se usará modo local mientras tanto.', { isError: true });
      }
    } catch (err) {
      Err.handle('authServerSave', err);
    }
  });

  // 4. Alta / Edición de suscripción (validación por cada campo)
  $('#sub-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    V.clearFormErrors(form);

    const selVal = $('#f-service-select').value;
    const nameEl = $('#f-name');
    const amountEl = $('#f-amount');
    const currencyEl = $('#f-currency');
    const cycleEl = $('#f-cycle');
    const dateEl = $('#f-date');
    const categoryEl = $('#f-category');
    const statusEl = $('#f-status');
    const notesEl = $('#f-notes');
    const alertEl = $('#form-error');
    const btn = $('#dialog-submit');

    let firstInvalid = null;

    if (!selVal) {
      V.setFieldError($('#service-select-trigger'), $('#err-f-service'), 'Selecciona un servicio del catálogo o "Otro servicio".');
      firstInvalid = firstInvalid || $('#service-select-trigger');
    }

    const preset = selVal && selVal !== '__custom__' && Catalog ? Catalog.findById(selVal) : null;
    let finalName = preset ? preset.name : '';
    if (selVal === '__custom__') {
      const nRes = V.validateServiceName(nameEl.value);
      if (!nRes.ok) {
        V.setFieldError(nameEl, $('#err-f-name'), nRes.error);
        firstInvalid = firstInvalid || nameEl;
      } else {
        finalName = nRes.value;
      }
    }

    const aRes = V.validatePrice(amountEl.value, { allowZero: false, min: 0.01, max: 999999.99, label: 'El monto' });
    if (!aRes.ok) { V.setFieldError(amountEl, $('#err-f-amount'), aRes.error); firstInvalid = firstInvalid || amountEl; }

    const curRes = V.validateSelect(currencyEl.value, V.VALID_CURRENCIES, 'la moneda');
    if (!curRes.ok) { V.setFieldError(currencyEl, $('#err-f-currency'), curRes.error); firstInvalid = firstInvalid || currencyEl; }

    const cycRes = V.validateSelect(cycleEl.value, V.VALID_CYCLES, 'la frecuencia');
    if (!cycRes.ok) { V.setFieldError(cycleEl, $('#err-f-cycle'), cycRes.error); firstInvalid = firstInvalid || cycleEl; }

    const dRes = V.validateISODate(dateEl.value);
    if (!dRes.ok) { V.setFieldError(dateEl, $('#err-f-date'), dRes.error); firstInvalid = firstInvalid || dateEl; }

    const catRes = V.validateSelect(categoryEl.value, V.VALID_CATEGORIES, 'la categoría');
    if (!catRes.ok) { V.setFieldError(categoryEl, $('#err-f-category'), catRes.error); firstInvalid = firstInvalid || categoryEl; }

    const stRes = V.validateSelect(statusEl.value, V.VALID_STATUS, 'el estado');
    if (!stRes.ok) { V.setFieldError(statusEl, $('#err-f-status'), stRes.error); firstInvalid = firstInvalid || statusEl; }

    const notesRes = V.validateNotes(notesEl.value);
    if (!notesRes.ok) { V.setFieldError(notesEl, $('#err-f-notes'), notesRes.error); firstInvalid = firstInvalid || notesEl; }

    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }

    const payload = {
      name: finalName,
      amount: aRes.value,
      currency: curRes.value,
      billing_cycle: cycRes.value,
      next_payment: dRes.value,
      category: catRes.value,
      status: stRes.value,
      notes: notesRes.value,
      id: app.editingId || undefined
    };

    setButtonLoading(btn, true, 'Guardando…');
    try {
      const res = await API.saveSubscription(payload);
      app.subs = await Store.getAllSubscriptions();
      const wasEdit = Boolean(app.editingId);
      closeSubModal();
      render();
      toast(
        res.queued
          ? `${payload.name} guardada localmente (se sincronizará al reconectar).`
          : wasEdit ? `${payload.name} actualizada.` : `${payload.name} agregada.`
      );
    } catch (err) {
      const msg = Err.formatUserMessage(err, 'No se pudo guardar la suscripción.');
      alertEl.textContent = msg;
      alertEl.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // 5. Formularios dinámicos dentro de Ajustes (Preferencias, Perfil, Servidor)
  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (form.id === 'settings-form') {
      e.preventDefault();
      V.clearFormErrors(form);
      const curEl = $('#s-currency');
      const budEl = $('#s-budget');
      const alertDaysEl = $('#s-alert');
      const alertBox = $('#settings-form-error');
      const btn = $('#settings-submit-btn');

      const curRes = V.validateSelect(curEl.value, V.VALID_CURRENCIES, 'la moneda base');
      const budRes = V.validatePrice(budEl.value, { allowZero: true, max: 10000000, label: 'El presupuesto mensual' });
      const daysRes = V.validateAlertDays(alertDaysEl.value);

      let firstInvalid = null;
      if (!curRes.ok) { V.setFieldError(curEl, $('#err-s-currency'), curRes.error); firstInvalid = firstInvalid || curEl; }
      if (!budRes.ok) { V.setFieldError(budEl, $('#err-s-budget'), budRes.error); firstInvalid = firstInvalid || budEl; }
      if (!daysRes.ok) { V.setFieldError(alertDaysEl, $('#err-s-alert'), daysRes.error); firstInvalid = firstInvalid || alertDaysEl; }
      if (firstInvalid) { firstInvalid.focus(); return; }

      setButtonLoading(btn, true, 'Guardando…');
      try {
        const res = await API.saveSettings({
          ...app.settings,
          base_currency: curRes.value,
          monthly_budget: budRes.value,
          alert_days: daysRes.value
        });
        app.settings = res.data;
        app.rates = await API.fetchExchangeRates(app.settings.base_currency, false);
        render();
        toast(res.queued ? 'Preferencias guardadas localmente.' : 'Preferencias guardadas.');
      } catch (err) {
        alertBox.textContent = Err.formatUserMessage(err, 'No se pudieron guardar las preferencias.');
        alertBox.hidden = false;
      } finally {
        setButtonLoading(btn, false);
      }
      return;
    }

    if (form.id === 'profile-form') {
      e.preventDefault();
      V.clearFormErrors(form);
      const nameEl = $('#prof-name');
      const curPassEl = $('#prof-current-pass');
      const newPassEl = $('#prof-new-pass');
      const confPassEl = $('#prof-confirm-pass');
      const alertBox = $('#prof-form-error');
      const btn = $('#prof-submit-btn');

      const nRes = V.validatePersonName(nameEl.value);
      let firstInvalid = null;
      if (!nRes.ok) { V.setFieldError(nameEl, $('#err-prof-name'), nRes.error); firstInvalid = firstInvalid || nameEl; }

      const wantsPassChange = Boolean(curPassEl.value || newPassEl.value || confPassEl.value);
      let payload = { name: nRes.value };

      if (wantsPassChange) {
        const cpRes = V.validatePassword(curPassEl.value, { isLogin: true });
        const npRes = V.validatePassword(newPassEl.value, { isLogin: false });
        const cfRes = V.validatePasswordConfirm(newPassEl.value, confPassEl.value);
        if (!cpRes.ok) { V.setFieldError(curPassEl, $('#err-prof-current-pass'), cpRes.error); firstInvalid = firstInvalid || curPassEl; }
        if (!npRes.ok) { V.setFieldError(newPassEl, $('#err-prof-new-pass'), npRes.error); firstInvalid = firstInvalid || newPassEl; }
        if (!cfRes.ok) { V.setFieldError(confPassEl, $('#err-prof-confirm-pass'), cfRes.error); firstInvalid = firstInvalid || confPassEl; }
        if (cpRes.ok && npRes.ok && cpRes.value === npRes.value) {
          V.setFieldError(newPassEl, $('#err-prof-new-pass'), 'La nueva contraseña debe ser diferente a la actual.');
          firstInvalid = firstInvalid || newPassEl;
        }
        payload = {
          name: nRes.value,
          current_password: cpRes.value,
          new_password: npRes.value,
          confirm_new_password: cfRes.value
        };
      }

      if (firstInvalid) { firstInvalid.focus(); return; }

      setButtonLoading(btn, true, 'Actualizando…');
      try {
        const updated = await API.updateProfile(payload);
        app.user = updated;
        render();
        toast('Perfil actualizado correctamente.');
      } catch (err) {
        const msg = Err.formatUserMessage(err, 'No se pudo actualizar el perfil.');
        if (err.field === 'current_password') V.setFieldError(curPassEl, $('#err-prof-current-pass'), msg);
        alertBox.textContent = msg;
        alertBox.hidden = false;
      } finally {
        setButtonLoading(btn, false);
      }
      return;
    }

    if (form.id === 'server-settings-form') {
      e.preventDefault();
      const input = $('#s-api-url');
      const res = V.validateServerUrl(input.value);
      if (!res.ok) {
        V.setFieldError(input, $('#err-s-api-url'), res.error);
        input.focus();
        return;
      }
      V.setFieldError(input, $('#err-s-api-url'), '');
      try {
        const mode = await API.setServerUrl(res.value);
        render();
        if (!res.value) {
          toast('Modo local en dispositivo activado.');
        } else if (mode === 'api') {
          toast('Servidor remoto conectado correctamente.');
        } else {
          toast('URL guardada, pero el servidor no respondió en este momento.', { isError: true });
        }
      } catch (err) {
        Err.handle('saveServerSettings', err);
      }
    }
  });

  // Cerrar modal al hacer clic en el fondo
  $('#sub-dialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeSubModal();
  });

  // Redimensionado de gráficos
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (app.user && (app.view === 'overview' || app.view === 'analytics')) render();
    }, 140);
  });

  // Recuperación de conectividad (sin Service Worker)
  window.addEventListener('online', async () => {
    if (!app.user) {
      await API.detectBackend();
      updateAuthConnectionBadge();
      return;
    }
    toast('Conexión recuperada. Verificando cambios pendientes…');
    try {
      const res = await API.syncPending();
      if (res.synced > 0) {
        app.subs = await Store.getAllSubscriptions();
        app.pays = await Store.getAllPayments();
        app.settings = await Store.getSettings();
        toast(`${res.synced} cambio(s) sincronizados automáticamente.`);
      }
      app.rates = await API.fetchExchangeRates(app.settings.base_currency, false);
      render();
    } catch (err) {
      Err.handle('onlineRecovery', err, { silent: true });
    }
  });

  window.addEventListener('offline', () => {
    if (app.user) {
      toast('Sin conexión. Los cambios se guardan localmente.');
      updateChrome();
    } else {
      updateAuthConnectionBadge();
    }
  });

  /* ==================== Arranque ==================== */
  API.subscribe((conn) => {
    app.conn = conn;
    updateChrome();
  });

  async function init() {
    try {
      const restoredUser = await API.restoreSession();
      if (document.fonts && document.fonts.ready) {
        await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 600))]);
      }
      if (restoredUser) {
        await enterAuthenticatedSession(restoredUser);
      } else {
        showAuthScreen();
      }
    } catch (err) {
      Err.handle('init', err, { banner: true, fallback: 'Error al iniciar la aplicación.' });
      showAuthScreen();
    } finally {
      const splash = $('#app-splash');
      if (splash) splash.classList.add('is-hidden');
    }
  }

  init();
})();
