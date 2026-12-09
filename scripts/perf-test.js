'use strict';

/**
 * Script de Evaluación de Rendimiento (SLI / SLO / SLA y Presupuesto de Errores).
 * Ejemplos:
 *   node scripts/perf-test.js --url=https://recurrente-mobile-api.onrender.com --requests=60
 *   node scripts/perf-test.js --local --requests=40 --out=perf-ci-report.json
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v === undefined ? true : v];
  })
);

const isLocal = Boolean(args.local);
const totalReqs = Math.max(10, Number(args.requests || 60));
const concurrency = Math.max(1, Number(args.concurrency || 5));
const outPath = args.out ? path.resolve(String(args.out)) : null;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runLoad(baseUrl) {
  const endpoints = ['/api/health', '/api/rates?base=MXN', '/api/rates?base=USD', '/api/health'];
  const durations = [];
  let okCount = 0;
  let err5xx = 0;
  let errNet = 0;

  // Calentamiento (1 petición para despertar Render si estaba dormido)
  const warmStart = Date.now();
  try {
    await fetch(`${baseUrl}/api/health`);
  } catch {}
  const warmupMs = Date.now() - warmStart;

  const benchStart = Date.now();
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalReqs) break;
      const ep = endpoints[idx % endpoints.length];
      const t0 = performance.now();
      try {
        const res = await fetch(`${baseUrl}${ep}`);
        await res.text();
        const dt = performance.now() - t0;
        durations.push(dt);
        if (res.status >= 500) err5xx++;
        else okCount++;
      } catch {
        const dt = performance.now() - t0;
        durations.push(dt);
        errNet++;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = Math.max(0.001, (Date.now() - benchStart) / 1000);

  const sorted = [...durations].sort((a, b) => a - b);
  const avgMs = Math.round((sorted.reduce((a, b) => a + b, 0) / sorted.length) * 100) / 100;
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  const p99Ms = percentile(sorted, 99);
  const minMs = Math.round(sorted[0] * 100) / 100;
  const maxMs = Math.round(sorted[sorted.length - 1] * 100) / 100;

  const failedTotal = err5xx + errNet;
  const availabilityPct = Math.round((((totalReqs - failedTotal) / totalReqs) * 100) * 1000) / 1000;
  const errorRatePct = Math.round(((failedTotal / totalReqs) * 100) * 1000) / 1000;
  const throughputRps = Math.round((totalReqs / elapsedSec) * 100) / 100;

  // Obtener métricas de recursos del servidor si /api/metrics está disponible
  let serverMetrics = null;
  try {
    const mRes = await fetch(`${baseUrl}/api/metrics`);
    if (mRes.ok) serverMetrics = await mRes.json();
  } catch {}

  const report = {
    executed_at: new Date().toISOString(),
    target: baseUrl,
    mode: isLocal ? 'local-ci' : 'production-live',
    config: { totalRequests: totalReqs, concurrency },
    warmupMs,
    elapsedSeconds: Math.round(elapsedSec * 100) / 100,
    sli_measured: {
      availability_pct: availabilityPct,
      error_rate_pct: errorRatePct,
      latency_min_ms: minMs,
      latency_avg_ms: avgMs,
      latency_p50_ms: p50Ms,
      latency_p95_ms: p95Ms,
      latency_p99_ms: p99Ms,
      latency_max_ms: maxMs,
      throughput_rps: throughputRps,
      ok_requests: okCount,
      failed_requests: failedTotal
    },
    slo_evaluation: [
      { id: 'SLO-01', metric: 'Disponibilidad de la API', target: '>= 99.5%', measured: `${availabilityPct}%`, status: availabilityPct >= 99.5 ? 'CUMPLE' : 'NO CUMPLE' },
      { id: 'SLO-02', metric: 'Tiempo de respuesta p95 (en caliente)', target: '<= 800 ms', measured: `${p95Ms} ms`, status: p95Ms <= 800 ? 'CUMPLE' : 'REQUIERE MEJORA' },
      { id: 'SLO-03', metric: 'Tasa de errores del servidor (5xx/red)', target: '<= 0.5%', measured: `${errorRatePct}%`, status: errorRatePct <= 0.5 ? 'CUMPLE' : 'NO CUMPLE' },
      { id: 'SLO-04', metric: 'Rendimiento mínimo concurrente', target: '>= 5 req/s', measured: `${throughputRps} req/s`, status: throughputRps >= 5 ? 'CUMPLE' : 'REQUIERE MEJORA' }
    ],
    error_budget: {
      slo_monthly_target_pct: 99.5,
      allowed_error_budget_pct: 0.5,
      monthly_minutes_budget: 216,
      consumed_budget_pct: Math.min(100, Math.round((errorRatePct / 0.5) * 10000) / 100),
      remaining_budget_pct: Math.max(0, Math.round((100 - (errorRatePct / 0.5) * 100) * 100) / 100)
    },
    server_resources: serverMetrics ? {
      cpu_pct: serverMetrics.cpu?.percent,
      memory_rss_mb: serverMetrics.memory?.rssMb,
      heap_used_mb: serverMetrics.memory?.heapUsedMb,
      database: serverMetrics.database
    } : null
  };

  console.log('\n=== Resultados de Evaluación de Rendimiento (Recurrente) ===');
  console.log(`Objetivo: ${baseUrl} (${totalReqs} peticiones, concurrencia ${concurrency})`);
  console.log(`Calentamiento inicial: ${warmupMs} ms | Tiempo total: ${report.elapsedSeconds} s`);
  console.log(`Disponibilidad (SLI): ${availabilityPct}% | Errores: ${errorRatePct}% | Throughput: ${throughputRps} req/s`);
  console.log(`Latencia (ms) -> Min: ${minMs} | Prom: ${avgMs} | p50: ${p50Ms} | p95: ${p95Ms} | p99: ${p99Ms} | Max: ${maxMs}`);
  for (const s of report.slo_evaluation) {
    console.log(`  [${s.status}] ${s.id} ${s.metric}: objetivo ${s.target} | medido ${s.measured}`);
  }
  console.log(`Presupuesto de Errores (0.5% = 216 min/mes): consumido ${report.error_budget.consumed_budget_pct}% | restante ${report.error_budget.remaining_budget_pct}%\n`);

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`Reporte JSON guardado en: ${outPath}`);
  }

  return report;
}

async function main() {
  if (isLocal) {
    delete process.env.DATABASE_URL;
    const tempDb = path.join(os.tmpdir(), `recurrente-perf-${Date.now()}.db`);
    process.env.DB_PATH = tempDb;
    const { server, init, getDb } = require('../server');
    await init();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      await runLoad(`http://127.0.0.1:${port}`);
    } finally {
      server.close();
      const db = getDb();
      if (db) await db.close();
      for (const sfx of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(tempDb + sfx); } catch {}
      }
    }
    return;
  }

  const baseUrl = String(args.url || 'https://recurrente-mobile-api.onrender.com').replace(/\/+$/, '');
  await runLoad(baseUrl);
}

main().catch((err) => {
  console.error('[PERF TEST ERROR]', err);
  process.exit(1);
});
