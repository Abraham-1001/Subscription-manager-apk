# Recurrente · Aplicación Móvil Android (APK) + Entorno DevOps (CI/CD, Monitoreo y Rendimiento)

Aplicación móvil Android (**Capacitor 6**) con backend **Node.js 22**, base de datos **PostgreSQL persistente en Neon**, autenticación multiusuario, validaciones contextuales, manejo centralizado de errores, **pipeline CI/CD en GitHub Actions**, **monitoreo en tiempo real** y **evaluación de rendimiento SLA/SLO/SLI**.

- **Producción:** `https://recurrente-mobile-api.onrender.com`
- **Panel de monitoreo en vivo:** `https://recurrente-mobile-api.onrender.com/monitor`
- **Métricas JSON:** `https://recurrente-mobile-api.onrender.com/api/metrics`
- **Health Check:** `https://recurrente-mobile-api.onrender.com/api/health`

## Estructura del repositorio

- `www/` — Aplicación web empaquetada en el APK (`index.html`, `styles.css`, `config.js`, `monitor.html`, `js/*`).
- `android/` — Proyecto nativo Android (Capacitor 6 + permisos `INTERNET`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS` + `@capacitor/local-notifications`).
- `server.js`, `db.js`, `monitoring.js` — Backend API REST, adaptador PostgreSQL/SQLite y telemetría/observabilidad.
- `.github/workflows/ci-cd.yml` — Pipeline CI/CD en GitHub Actions (lint/sintaxis, 13 pruebas, benchmark, compilación de APK y despliegue en `staging` y `production`).
- `scripts/deploy.js` — Script de despliegue continuo vía Render Deploy Hooks + verificación de `/api/health`.
- `scripts/perf-test.js` — Script de pruebas de carga y evaluación SLA/SLO/SLI + Presupuesto de Errores.
- `test-api.js` — Suite de 13 pruebas automatizadas (auth, aislamiento multiusuario, validaciones, monitoreo y manejo de errores).
- `documentacion/` — Historias de usuario, matriz de casos de prueba, evidencias y reporte técnico DevOps.

## Comandos principales

```bash
# Ejecutar servidor localmente (usa SQLite si no hay DATABASE_URL, o PostgreSQL si existe DATABASE_URL)
npm start

# Ejecutar suite de 13 pruebas automatizadas
npm test

# Ejecutar prueba de rendimiento local (CI)
npm run perf:local

# Ejecutar prueba de rendimiento real contra producción
npm run perf:prod

# Sincronizar cambios hacia Android (Capacitor)
npx cap sync android
```

## Flujo CI/CD (GitHub Actions + Render)

1. **Desarrollo (local):** cambios y pruebas con `npm test`.
2. **Preproducción (`staging`):** al hacer `git push origin staging`, GitHub Actions ejecuta pruebas, genera reportes y despliega al servicio Staging en Render.
3. **Producción (`main`):** al hacer `git push origin main`, GitHub Actions ejecuta pruebas, compila `app-debug.apk` como artefacto descargable y despliega a producción verificando `/api/health`.

## Monitoreo y Evaluación de Rendimiento

- **Métricas en vivo (`/monitor` y `/api/metrics`):** CPU (%), memoria (RSS/Heap), tiempo de respuesta (prom/p50/p95/p99), disponibilidad, tráfico por ruta/código HTTP, logs centralizados, trazas (`X-Trace-Id`) y alarmas por umbrales.
- **Monitoreo externo:** UptimeRobot consultando `/api/health` cada 5 minutos con alertas por correo electrónico.
- **Indicadores:** 4 SLA, 4 SLO, 4 SLI y Presupuesto de Errores (`0.5%` = `216 min/mes`) evaluados con datos reales en `documentacion/resultados-rendimiento.json` y `documentacion/04_Reporte_DevOps_CD_Monitoreo_Rendimiento_Recurrente.docx`.
