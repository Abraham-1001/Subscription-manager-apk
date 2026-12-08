/* ==========================================================================
   Recurrente · Validaciones contextuales y sanitización en tiempo real
   Cada campo tiene reglas adaptadas a su contexto (precios, enteros, fechas,
   nombres de persona, nombres de servicio, correos, contraseñas, notas, URL).
   ========================================================================== */
(() => {
  const VALID_CURRENCIES = new Set(['MXN', 'USD', 'EUR']);
  const VALID_CYCLES = new Set(['weekly', 'monthly', 'quarterly', 'yearly']);
  const VALID_STATUS = new Set(['active', 'paused']);
  const VALID_CATEGORIES = new Set([
    'Streaming', 'Música', 'Software', 'Nube', 'Juegos', 'Salud', 'Servicios', 'Educación', 'Otros'
  ]);

  const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  const PERSON_NAME_RE = /^[\p{L}][\p{L}\s'.-]{1,59}$/u;
  const SERVICE_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}\s&.+/'()_-]{0,79}$/u;
  const CONTROL_OR_HTML_RE = /[\x00-\x1F\x7F<>]/g;

  /* ==================== Sanitizadores de entrada en tiempo real ==================== */

  // Precio o monto monetario positivo: solo dígitos y un punto decimal (máx. 2 decimales).
  // Bloquea letras (incluida 'e'/'E'), signo negativo '-', signo '+' y símbolos inválidos.
  function sanitizeDecimal(raw, { maxDecimals = 2, maxIntDigits = 7 } = {}) {
    let s = String(raw ?? '').replace(/,/g, '.');
    s = s.replace(/[^0-9.]/g, '');
    const firstDot = s.indexOf('.');
    if (firstDot !== -1) {
      const intPart = s.slice(0, firstDot).slice(0, maxIntDigits);
      const decPart = s.slice(firstDot + 1).replace(/\./g, '').slice(0, maxDecimals);
      return `${intPart}.${decPart}`;
    }
    return s.slice(0, maxIntDigits);
  }

  // Entero positivo estricto (ej. días de alerta): solo dígitos 0-9.
  function sanitizeInteger(raw, { maxDigits = 3 } = {}) {
    return String(raw ?? '').replace(/[^0-9]/g, '').slice(0, maxDigits);
  }

  // Nombre de persona: solo letras Unicode, espacios, apóstrofe, punto y guion (sin números ni símbolos).
  function sanitizePersonName(raw) {
    return String(raw ?? '')
      .replace(/[^\p{L}\s'.-]/gu, '')
      .replace(/\s{2,}/g, ' ')
      .slice(0, 60);
  }

  // Correo electrónico: sin espacios ni caracteres de control.
  function sanitizeEmail(raw) {
    return String(raw ?? '').replace(/\s+/g, '').replace(CONTROL_OR_HTML_RE, '').slice(0, 120);
  }

  // Nombre de servicio personalizado: sin caracteres de control ni < >.
  function sanitizeServiceName(raw) {
    return String(raw ?? '').replace(CONTROL_OR_HTML_RE, '').slice(0, 80);
  }

  // Notas o búsquedas: sin caracteres de control ni < >.
  function sanitizeFreeText(raw, maxLen = 200) {
    return String(raw ?? '').replace(CONTROL_OR_HTML_RE, '').slice(0, maxLen);
  }

  // Bloqueo preventivo de teclas inválidas en campos numéricos (escritorio + móvil)
  function guardNumericKeydown(e, { allowDecimal = true } = {}) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const allowedNav = ['Backspace', 'Delete', 'Tab', 'Escape', 'Enter', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (allowedNav.includes(e.key)) return;
    if (e.key === 'e' || e.key === 'E' || e.key === '-' || e.key === '+') {
      e.preventDefault();
      return;
    }
    if (allowDecimal && (e.key === '.' || e.key === ',')) {
      if (e.target.value.includes('.')) e.preventDefault();
      return;
    }
    if (!/^[0-9]$/.test(e.key)) {
      e.preventDefault();
    }
  }

  /* ==================== Validadores por contexto ==================== */

  function validatePersonName(raw) {
    const value = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!value) return { ok: false, error: 'Ingresa tu nombre completo.' };
    if (value.length < 2) return { ok: false, error: 'El nombre debe tener al menos 2 caracteres.' };
    if (value.length > 60) return { ok: false, error: 'El nombre no puede superar 60 caracteres.' };
    if (/\d/.test(value)) return { ok: false, error: 'El nombre no debe contener números.' };
    if (!PERSON_NAME_RE.test(value)) {
      return { ok: false, error: 'Usa únicamente letras y espacios (sin símbolos especiales).' };
    }
    return { ok: true, value };
  }

  function validateEmail(raw) {
    const value = String(raw ?? '').trim().toLowerCase();
    if (!value) return { ok: false, error: 'Ingresa tu correo electrónico.' };
    if (value.length > 120) return { ok: false, error: 'El correo es demasiado largo (máximo 120 caracteres).' };
    if (/\s/.test(value)) return { ok: false, error: 'El correo no puede contener espacios.' };
    if (!EMAIL_RE.test(value)) return { ok: false, error: 'Ingresa un correo electrónico válido (ej. nombre@dominio.com).' };
    return { ok: true, value };
  }

  function checkPasswordRules(raw) {
    const s = String(raw ?? '');
    return {
      len: s.length >= 8 && s.length <= 128,
      upper: /[A-ZÁÉÍÓÚÑ]/.test(s),
      lower: /[a-záéíóúñ]/.test(s),
      digit: /[0-9]/.test(s)
    };
  }

  function validatePassword(raw, { isLogin = false } = {}) {
    const value = String(raw ?? '');
    if (!value) return { ok: false, error: 'Ingresa tu contraseña.' };
    if (value.length > 128) return { ok: false, error: 'La contraseña no puede superar 128 caracteres.' };
    if (isLogin) {
      if (value.trim().length === 0) return { ok: false, error: 'La contraseña no puede ser solo espacios.' };
      return { ok: true, value };
    }
    const rules = checkPasswordRules(value);
    if (!rules.len) return { ok: false, error: 'La contraseña debe tener al menos 8 caracteres.' };
    if (!rules.upper) return { ok: false, error: 'Incluye al menos una letra mayúscula.' };
    if (!rules.lower) return { ok: false, error: 'Incluye al menos una letra minúscula.' };
    if (!rules.digit) return { ok: false, error: 'Incluye al menos un número.' };
    return { ok: true, value };
  }

  function validatePasswordConfirm(password, confirm) {
    const c = String(confirm ?? '');
    if (!c) return { ok: false, error: 'Confirma tu contraseña.' };
    if (String(password ?? '') !== c) return { ok: false, error: 'Las contraseñas no coinciden.' };
    return { ok: true, value: c };
  }

  function validateServiceName(raw) {
    const value = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!value) return { ok: false, error: 'Escribe el nombre del servicio.' };
    if (value.length < 2) return { ok: false, error: 'El nombre del servicio debe tener al menos 2 caracteres.' };
    if (value.length > 80) return { ok: false, error: 'El nombre del servicio no puede superar 80 caracteres.' };
    if (/[<>]/.test(value)) return { ok: false, error: 'El nombre no puede incluir los caracteres < o >.' };
    if (!SERVICE_NAME_RE.test(value)) {
      return { ok: false, error: 'El nombre debe comenzar con letra o número y solo usar símbolos válidos (& . + - /).' };
    }
    return { ok: true, value };
  }

  function validatePrice(raw, { allowZero = false, min = 0.01, max = 999999.99, label = 'El monto' } = {}) {
    const text = String(raw ?? '').trim();
    if (text === '') return { ok: false, error: `${label} es obligatorio.` };
    if (!/^\d+(\.\d{1,2})?$/.test(text)) {
      return { ok: false, error: `${label} solo acepta números positivos con hasta 2 decimales.` };
    }
    const num = Number(text);
    if (!Number.isFinite(num)) return { ok: false, error: `${label} no es un número válido.` };
    if (num < 0) return { ok: false, error: `${label} no puede ser negativo.` };
    if (!allowZero && num < min) {
      return { ok: false, error: `${label} debe ser mayor a 0.` };
    }
    if (num > max) {
      return { ok: false, error: `${label} no puede superar ${max.toLocaleString('es-MX')}.` };
    }
    return { ok: true, value: Math.round((num + Number.EPSILON) * 100) / 100 };
  }

  function validateAlertDays(raw) {
    const text = String(raw ?? '').trim();
    if (text === '') return { ok: false, error: 'Ingresa los días de anticipación (entre 1 y 30).' };
    if (!/^\d+$/.test(text)) {
      return { ok: false, error: 'Solo se permiten números enteros positivos (sin decimales ni letras).' };
    }
    const num = parseInt(text, 10);
    if (!Number.isInteger(num) || num < 1 || num > 30) {
      return { ok: false, error: 'La anticipación debe estar entre 1 y 30 días.' };
    }
    return { ok: true, value: num };
  }

  function validateISODate(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return { ok: false, error: 'Selecciona la fecha del próximo cobro.' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return { ok: false, error: 'Formato de fecha inválido (usa AAAA-MM-DD).' };
    }
    const [y, m, d] = value.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      return { ok: false, error: 'La fecha seleccionada no existe en el calendario.' };
    }
    const nowYear = new Date().getFullYear();
    if (y < nowYear - 2 || y > nowYear + 5) {
      return { ok: false, error: `La fecha debe estar entre ${nowYear - 2} y ${nowYear + 5}.` };
    }
    return { ok: true, value };
  }

  function validateNotes(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return { ok: true, value: null };
    if (value.length > 200) return { ok: false, error: 'Las notas no pueden superar 200 caracteres.' };
    if (/[<>]/.test(value)) return { ok: false, error: 'Las notas no pueden incluir los caracteres < o >.' };
    return { ok: true, value };
  }

  function validateSelect(raw, validSet, label) {
    const value = String(raw ?? '').trim();
    if (!validSet.has(value)) {
      return { ok: false, error: `Selecciona una opción válida para ${label}.` };
    }
    return { ok: true, value };
  }

  function validateServerUrl(raw) {
    const value = String(raw ?? '').trim().replace(/\/+$/, '');
    if (!value) return { ok: true, value: '' };
    if (value.length > 200) return { ok: false, error: 'La URL es demasiado larga (máximo 200 caracteres).' };
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'La URL debe comenzar con https:// o http://.' };
      }
      if (!parsed.hostname) return { ok: false, error: 'Ingresa un dominio o IP válidos.' };
      return { ok: true, value: parsed.origin + parsed.pathname.replace(/\/+$/, '') };
    } catch {
      return { ok: false, error: 'URL inválida. Ejemplo: https://tu-app.onrender.com' };
    }
  }

  /* ==================== Helper visual para errores en campos ==================== */
  function setFieldError(inputEl, errorEl, message) {
    if (inputEl) {
      if (message) {
        inputEl.classList.add('is-invalid');
        inputEl.setAttribute('aria-invalid', 'true');
      } else {
        inputEl.classList.remove('is-invalid');
        inputEl.removeAttribute('aria-invalid');
      }
    }
    if (errorEl) {
      errorEl.textContent = message || '';
    }
  }

  function clearFormErrors(formEl) {
    if (!formEl) return;
    formEl.querySelectorAll('.is-invalid').forEach((el) => {
      el.classList.remove('is-invalid');
      el.removeAttribute('aria-invalid');
    });
    formEl.querySelectorAll('.field-msg-error').forEach((el) => {
      el.textContent = '';
    });
    formEl.querySelectorAll('.form-alert-error').forEach((el) => {
      el.textContent = '';
      el.hidden = true;
    });
  }

  window.RecurrenteValidators = {
    VALID_CURRENCIES,
    VALID_CYCLES,
    VALID_STATUS,
    VALID_CATEGORIES,
    sanitizeDecimal,
    sanitizeInteger,
    sanitizePersonName,
    sanitizeEmail,
    sanitizeServiceName,
    sanitizeFreeText,
    guardNumericKeydown,
    validatePersonName,
    validateEmail,
    checkPasswordRules,
    validatePassword,
    validatePasswordConfirm,
    validateServiceName,
    validatePrice,
    validateAlertDays,
    validateISODate,
    validateNotes,
    validateSelect,
    validateServerUrl,
    setFieldError,
    clearFormErrors
  };
})();
