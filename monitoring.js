'use strict';

const os = require('node:os');
const crypto = require('node:crypto');

/**
 * Módulo ligero de observabilidad y monitoreo para Recurrente Mobile API.
 * Registra sin afectar la aplicación:
 *  - Uso de CPU (%) y carga del sistema
 *  - Uso de memoria (RSS / Heap MB)
 *  - Tiempo de respuesta (promedio, p50, p95, p99 en ms)
 *  - Disponibilidad (uptime y porcentaje de respuestas sin error 5xx)
 *  - Tráfico (peticiones totales, req/min, desglose por ruta y código HTTP)
 *  - Registros centralizados (Logs estructurados)
 *  - Trazas distribuidas (Traces con X-Trace-Id por petición)
 *  - Alarmas automáticas por umbrales
 */
const MAX_LATENCIES = 500;
const MAX_LOGS = 120;
const MAX_TRACES = 60;
const MAX_ALARMS = 30;
const MAX_TIMESTAMPS = 2000;

const THRESHOLDS = {
  cpuPct: 80,
  memoryRssMb: 400,
  p95LatencyMs: 1000,
  errorRate5xxPct: 1.0
};

const startedAt = Date.now();
let totalRequests = 0;
let serverErrors5xx = 0;
let clientErrors4xx = 0;
let success2xx3xx = 0;

const statusBuckets = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
const endpointStats = new Map();
const latencies = [];
const recentTimestamps = [];
const logs = [];
const traces = [];
const alarms = [];

// Muestreo periódico de CPU (%)
let lastCpuUsage = process.cpuUsage();
let lastCpuTime = Date.now();
let currentCpuPct = 0;

function sampleCpu() {
  const now = Date.now();
  const elapsedMs = Math.max(1, now - lastCpuTime);
  const diff = process.cpuUsage(lastCpuUsage);
  const cpuMs = (diff.user + diff.system) / 1000;
  const cores = Math.max(1, os.cpus()?.length || 1);
  currentCpuPct = Math.min(100, Math.round(((cpuMs / (elapsedMs * cores)) * 100) * 100) / 100);
  lastCpuUsage = process.cpuUsage();
  lastCpuTime = now;
}

const cpuTimer = setInterval(sampleCpu, 2000);
cpuTimer.unref();

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return Math.round(sortedArr[idx] * 100) / 100;
}

function normalizePath(pathname) {
  return String(pathname || '/')
    .replace(/\/api\/subscriptions\/[^/]+\/pay$/, '/api/subscriptions/:id/pay')
    .replace(/\/api\/subscriptions\/[^/]+$/, '/api/subscriptions/:id')
    .replace(/\/api\/payments\/[^/]+$/, '/api/payments/:id');
}

function addLog(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...meta
  };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  return entry;
}

function raiseAlarm(code, severity, message, value, threshold) {
  const now = Date.now();
  const recentSame = alarms.find((a) => a.code === code && (now - Date.parse(a.timestamp)) < 60000);
  if (recentSame) return;
  const alarm = {
    id: `ALM-${Date.now().toString(36).toUpperCase()}`,
    timestamp: new Date().toISOString(),
    code,
    severity,
    message,
    value,
    threshold
  };
  alarms.push(alarm);
  if (alarms.length > MAX_ALARMS) alarms.shift();
  addLog('WARN', `[ALARMA ${code}] ${message}`, { value, threshold });
}

function evaluateAlarms(snapshot) {
  const active = [];
  if (snapshot.cpu.percent > THRESHOLDS.cpuPct) {
    const msg = `Uso de CPU elevado: ${snapshot.cpu.percent}% (umbral ${THRESHOLDS.cpuPct}%)`;
    active.push({ code: 'HIGH_CPU', severity: 'HIGH', message: msg });
    raiseAlarm('HIGH_CPU', 'HIGH', msg, snapshot.cpu.percent, THRESHOLDS.cpuPct);
  }
  if (snapshot.memory.rssMb > THRESHOLDS.memoryRssMb) {
    const msg = `Uso de memoria RSS alto: ${snapshot.memory.rssMb} MB (umbral ${THRESHOLDS.memoryRssMb} MB)`;
    active.push({ code: 'HIGH_MEMORY', severity: 'HIGH', message: msg });
    raiseAlarm('HIGH_MEMORY', 'HIGH', msg, snapshot.memory.rssMb, THRESHOLDS.memoryRssMb);
  }
  if (snapshot.latency.p95Ms > THRESHOLDS.p95LatencyMs && snapshot.traffic.totalRequests >= 5) {
    const msg = `Latencia p95 alta: ${snapshot.latency.p95Ms} ms (umbral ${THRESHOLDS.p95LatencyMs} ms)`;
    active.push({ code: 'HIGH_LATENCY', severity: 'MEDIUM', message: msg });
    raiseAlarm('HIGH_LATENCY', 'MEDIUM', msg, snapshot.latency.p95Ms, THRESHOLDS.p95LatencyMs);
  }
  if (snapshot.availability.errorRate5xxPct > THRESHOLDS.errorRate5xxPct && snapshot.traffic.totalRequests >= 10) {
    const msg = `Tasa de errores 5xx elevada: ${snapshot.availability.errorRate5xxPct}% (umbral ${THRESHOLDS.errorRate5xxPct}%)`;
    active.push({ code: 'HIGH_5XX_RATE', severity: 'CRITICAL', message: msg });
    raiseAlarm('HIGH_5XX_RATE', 'CRITICAL', msg, snapshot.availability.errorRate5xxPct, THRESHOLDS.errorRate5xxPct);
  }
  return active;
}

function trackRequest(req, res, pathname) {
  const traceId = crypto.randomBytes(6).toString('hex');
  const startNs = process.hrtime.bigint();
  res.setHeader('X-Trace-Id', traceId);

  // Evitar contaminar métricas con el propio polling del dashboard /api/metrics
  const isMetricsPoll = pathname === '/api/metrics';

  res.on('finish', () => {
    const durationMs = Math.round((Number(process.hrtime.bigint() - startNs) / 1e6) * 100) / 100;
    const status = res.statusCode || 200;
    const route = normalizePath(pathname);

    if (!isMetricsPoll) {
      totalRequests += 1;
      const now = Date.now();
      recentTimestamps.push(now);
      if (recentTimestamps.length > MAX_TIMESTAMPS) recentTimestamps.shift();

      if (status >= 500) {
        serverErrors5xx += 1;
        statusBuckets['5xx'] += 1;
      } else if (status >= 400) {
        clientErrors4xx += 1;
        statusBuckets['4xx'] += 1;
      } else if (status >= 300) {
        success2xx3xx += 1;
        statusBuckets['3xx'] += 1;
      } else {
        success2xx3xx += 1;
        statusBuckets['2xx'] += 1;
      }

      latencies.push(durationMs);
      if (latencies.length > MAX_LATENCIES) latencies.shift();

      const key = `${req.method} ${route}`;
      const ep = endpointStats.get(key) || { endpoint: key, count: 0, errors: 0, totalMs: 0, maxMs: 0 };
      ep.count += 1;
      if (status >= 400) ep.errors += 1;
      ep.totalMs += durationMs;
      if (durationMs > ep.maxMs) ep.maxMs = durationMs;
      endpointStats.set(key, ep);

      traces.push({
        traceId,
        timestamp: new Date().toISOString(),
        method: req.method,
        path: route,
        status,
        durationMs
      });
      if (traces.length > MAX_TRACES) traces.shift();

      const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
      addLog(level, `${req.method} ${route} -> ${status} (${durationMs} ms)`, { traceId, status, durationMs });
    }
  });

  return traceId;
}

function getMetricsSnapshot(extra = {}) {
  const mem = process.memoryUsage();
  const totalSysMem = os.totalmem() || 1;
  const freeSysMem = os.freemem() || 0;
  const sortedLat = [...latencies].sort((a, b) => a - b);
  const avgMs = sortedLat.length
    ? Math.round((sortedLat.reduce((acc, v) => acc + v, 0) / sortedLat.length) * 100) / 100
    : 0;

  const oneMinAgo = Date.now() - 60000;
  const reqPerMin = recentTimestamps.filter((ts) => ts >= oneMinAgo).length;

  const availabilityPct = totalRequests > 0
    ? Math.round((((totalRequests - serverErrors5xx) / totalRequests) * 100) * 1000) / 1000
    : 100;
  const errorRate5xxPct = totalRequests > 0
    ? Math.round(((serverErrors5xx / totalRequests) * 100) * 1000) / 1000
    : 0;

  const endpoints = [...endpointStats.values()]
    .map((e) => ({
      endpoint: e.endpoint,
      count: e.count,
      errors: e.errors,
      avgMs: Math.round((e.totalMs / e.count) * 100) / 100,
      maxMs: Math.round(e.maxMs * 100) / 100
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  const snapshot = {
    service: 'recurrente-mobile-api',
    environment: process.env.APP_ENV || (process.env.RENDER ? 'production' : 'development'),
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    ...extra,
    cpu: {
      percent: currentCpuPct,
      cores: os.cpus()?.length || 1,
      loadAvg1m: Math.round((os.loadavg()[0] || 0) * 100) / 100
    },
    memory: {
      rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
      heapTotalMb: Math.round((mem.heapTotal / 1048576) * 10) / 10,
      systemUsedPct: Math.round((((totalSysMem - freeSysMem) / totalSysMem) * 100) * 10) / 10
    },
    latency: {
      sampleSize: sortedLat.length,
      avgMs,
      p50Ms: percentile(sortedLat, 50),
      p95Ms: percentile(sortedLat, 95),
      p99Ms: percentile(sortedLat, 99),
      maxMs: sortedLat.length ? sortedLat[sortedLat.length - 1] : 0,
      recentSeries: latencies.slice(-30)
    },
    availability: {
      uptimePct: availabilityPct,
      errorRate5xxPct,
      successRequests: success2xx3xx,
      clientErrors4xx,
      serverErrors5xx
    },
    traffic: {
      totalRequests,
      requestsLastMinute: reqPerMin,
      statusBuckets: { ...statusBuckets },
      endpoints
    },
    thresholds: THRESHOLDS,
    activeAlarms: [],
    alarmHistory: alarms.slice(-15).reverse(),
    traces: traces.slice(-25).reverse(),
    logs: logs.slice(-40).reverse()
  };

  snapshot.activeAlarms = evaluateAlarms(snapshot);
  return snapshot;
}

addLog('INFO', 'Módulo de monitoreo y observabilidad inicializado.');

module.exports = {
  trackRequest,
  getMetricsSnapshot,
  addLog
};
