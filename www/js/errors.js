/* ==========================================================================
   Recurrente · Manejo centralizado de errores
   Traduce errores técnicos (red, HTTP, IndexedDB, validación, sesión) a
   mensajes claros en español y captura fallos inesperados globales.
   ========================================================================== */
(() => {
  const MAX_LOG = 50;
  const errorLog = [];
  let onToast = null;

  class AppError extends Error {
    constructor(message, { code = 'UNKNOWN_ERROR', status = 0, field = null, cause = null } = {}) {
      super(message);
      this.name = 'AppError';
      this.code = code;
      this.status = status;
      this.field = field;
      this.cause = cause;
    }
  }

  function record(context, err) {
    const entry = {
      at: new Date().toISOString(),
      context: String(context || 'app'),
      code: err?.code || 'ERR',
      status: err?.status || 0,
      message: err?.message || String(err || 'Error desconocido')
    };
    errorLog.push(entry);
    if (errorLog.length > MAX_LOG) errorLog.shift();
    console.error(`[Recurrente:${entry.context}]`, err);
    return entry;
  }

  function formatUserMessage(err, fallback = 'Ocurrió un error inesperado. Intenta de nuevo.') {
    if (!err) return fallback;
    if (err instanceof AppError && err.message) return err.message;

    const raw = String(err.message || err || '').trim();
    const name = String(err.name || '');

    if (name === 'AbortError' || /aborted|timeout/i.test(raw)) {
      return 'La conexión tardó demasiado en responder. Verifica tu internet o intenta de nuevo.';
    }
    if (name === 'QuotaExceededError') {
      return 'El almacenamiento local del dispositivo está lleno. Libera espacio e intenta nuevamente.';
    }
    if (/Failed to fetch|NetworkError|Load failed|ERR_NETWORK/i.test(raw)) {
      return 'No se pudo conectar con el servidor. Verifica tu conexión o usa el modo local.';
    }
    if (/IndexedDB|IDBDatabase|InvalidStateError|VersionError/i.test(raw)) {
      return 'No se pudo acceder a la base de datos local del dispositivo. Reinicia la aplicación e intenta de nuevo.';
    }
    if (/JSON/i.test(raw) && /Unexpected|mal formado/i.test(raw)) {
      return 'La respuesta recibida no tiene un formato válido.';
    }
    if (err.status === 401) {
      return raw || 'Tu sesión expiró. Inicia sesión nuevamente.';
    }
    if (err.status === 403) {
      return raw || 'No tienes permiso para realizar esta acción.';
    }
    if (err.status === 404) {
      return raw || 'El registro solicitado no existe o ya fue eliminado.';
    }
    if (err.status === 409) {
      return raw || 'Ya existe un registro con esos datos.';
    }
    if (err.status === 429) {
      return raw || 'Demasiados intentos seguidos. Espera un momento antes de volver a intentarlo.';
    }
    if (err.status >= 500) {
      return 'El servidor presentó un error interno. Intenta nuevamente en unos momentos.';
    }

    return raw || fallback;
  }

  function showGlobalBanner(message) {
    const bar = document.getElementById('global-error-banner');
    const txt = document.getElementById('global-error-text');
    if (!bar || !txt) return;
    txt.textContent = message;
    bar.hidden = false;
  }

  function hideGlobalBanner() {
    const bar = document.getElementById('global-error-banner');
    if (bar) bar.hidden = true;
  }

  function handle(context, err, { silent = false, banner = false, fallback } = {}) {
    record(context, err);
    const msg = formatUserMessage(err, fallback);
    if (!silent) {
      if (banner) showGlobalBanner(msg);
      else if (typeof onToast === 'function') onToast(msg, { isError: true, duration: 4800 });
      else showGlobalBanner(msg);
    }
    return msg;
  }

  function setToastHandler(fn) {
    onToast = typeof fn === 'function' ? fn : null;
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest('#global-error-close')) {
      hideGlobalBanner();
    }
  });

  window.addEventListener('error', (e) => {
    if (!e || !e.error) return;
    handle('window.error', e.error, { banner: true });
  });

  window.addEventListener('unhandledrejection', (e) => {
    if (!e) return;
    e.preventDefault();
    handle('unhandledrejection', e.reason, {
      fallback: 'Se produjo un error inesperado en segundo plano.'
    });
  });

  window.RecurrenteErrors = {
    AppError,
    record,
    formatUserMessage,
    handle,
    showGlobalBanner,
    hideGlobalBanner,
    setToastHandler,
    getLog: () => [...errorLog]
  };
})();
