'use strict';

/**
 * Script de despliegue continuo (CD) para Recurrente Mobile API.
 * Uso:
 *   node scripts/deploy.js staging
 *   node scripts/deploy.js production
 *
 * 1) Si existe el Deploy Hook de Render en las variables de entorno, dispara el despliegue.
 * 2) Ejecuta un Smoke Health Check contra /api/health para confirmar disponibilidad post-despliegue.
 */
const envName = (process.argv[2] || 'production').toLowerCase();

const config = {
  staging: {
    hook: process.env.RENDER_DEPLOY_HOOK_STAGING || '',
    url: (process.env.STAGING_URL || '').replace(/\/+$/, '')
  },
  production: {
    hook: process.env.RENDER_DEPLOY_HOOK_PROD || '',
    url: (process.env.PROD_URL || 'https://recurrente-mobile-api.onrender.com').replace(/\/+$/, '')
  }
}[envName];

if (!config) {
  console.error(`Ambiente no reconocido: "${envName}". Usa "staging" o "production".`);
  process.exit(1);
}

async function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function verifyHealth(baseUrl, retries = 8) {
  const target = `${baseUrl}/api/health`;
  for (let i = 1; i <= retries; i++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const t0 = Date.now();
      const res = await fetch(target, { signal: controller.signal });
      clearTimeout(timer);
      const ms = Date.now() - t0;
      if (res.ok) {
        const json = await res.json();
        console.log(`[CD] Health Check OK en intento ${i}/${retries} (${ms} ms):`, JSON.stringify(json));
        return json;
      }
      console.warn(`[CD] Intento ${i}/${retries} devolvió HTTP ${res.status}`);
    } catch (err) {
      console.warn(`[CD] Intento ${i}/${retries} sin respuesta (${err.message})`);
    }
    await wait(5000);
  }
  throw new Error(`El endpoint de salud ${target} no respondió después de ${retries} intentos.`);
}

async function run() {
  console.log(`\n=== Despliegue Continuo (CD) · Ambiente: ${envName.toUpperCase()} ===`);

  if (config.hook) {
    console.log('[CD] Disparando Render Deploy Hook...');
    const res = await fetch(config.hook, { method: 'POST' });
    if (!res.ok) {
      throw new Error(`Render Deploy Hook respondió HTTP ${res.status}`);
    }
    const text = await res.text();
    console.log(`[CD] Render aceptó el despliegue (HTTP ${res.status}): ${text.slice(0, 180)}`);
    console.log('[CD] Esperando 15 s iniciales antes de verificar salud...');
    await wait(15000);
  } else {
    console.log(`[CD] Nota: No se configuró el secret Deploy Hook para ${envName}; Render despliega vía auto-deploy de rama.`);
  }

  if (config.url) {
    await verifyHealth(config.url);
    console.log(`[CD] Ambiente ${envName.toUpperCase()} verificado y en línea: ${config.url}\n`);
  } else {
    console.log(`[CD] Nota: Configura el secret STAGING_URL en GitHub para habilitar el Health Check automático en staging.\n`);
  }
}

run().catch((err) => {
  console.error('[CD ERROR]', err.message);
  process.exit(1);
});
