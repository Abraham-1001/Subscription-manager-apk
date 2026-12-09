'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

// Usar base de datos temporal aislada para no tocar datos reales
delete process.env.DATABASE_URL;
const tempDb = path.join(os.tmpdir(), `recurrente-mobile-test-${Date.now()}.db`);
process.env.DB_PATH = tempDb;

const { server, init, getDb } = require('./server');
const { toPgParams } = require('./db');

async function req(baseUrl, pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function run() {
  await init();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const BASE = `http://127.0.0.1:${port}`;
  let passed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      console.error(`  ✗ ${name}`);
      throw err;
    }
  }

  console.log('\nEjecutando pruebas de Recurrente Mobile (Auth, Aislamiento, Validaciones, Errores, Sin PWA)...\n');

  try {
    await test('Adaptador PostgreSQL convierte placeholders ? a $1, $2, $3', async () => {
      const converted = toPgParams('SELECT * FROM users WHERE email = ? AND id = ? LIMIT ?');
      assert.equal(converted, 'SELECT * FROM users WHERE email = $1 AND id = $2 LIMIT $3');
    });

    await test('GET y HEAD /api/health responden 200 OK (compatible con UptimeRobot) y exponen X-Trace-Id', async () => {
      const r = await req(BASE, '/api/health');
      assert.equal(r.status, 200);
      assert.equal(r.json.status, 'ok');
      assert.equal(r.json.version, '3.1.0');
      assert.ok(r.headers.get('x-trace-id'), 'Debe incluir X-Trace-Id para trazabilidad');

      const h = await fetch(`${BASE}/api/health`, { method: 'HEAD' });
      assert.equal(h.status, 200);
    });

    await test('GET /api/metrics expone CPU, memoria, latencia, disponibilidad, tráfico, trazas y logs', async () => {
      const r = await req(BASE, '/api/metrics');
      assert.equal(r.status, 200);
      assert.ok(typeof r.json.cpu.percent === 'number');
      assert.ok(typeof r.json.memory.rssMb === 'number');
      assert.ok(typeof r.json.latency.p95Ms === 'number');
      assert.ok(typeof r.json.availability.uptimePct === 'number');
      assert.ok(r.json.traffic.totalRequests >= 1);
      assert.ok(Array.isArray(r.json.traces));
      assert.ok(Array.isArray(r.json.logs));
    });

    await test('Archivos PWA eliminados: /manifest.json y /sw.js devuelven 404', async () => {
      const m = await req(BASE, '/manifest.json');
      const sw = await req(BASE, '/sw.js');
      assert.equal(m.status, 404);
      assert.equal(sw.status, 404);
    });

    await test('Rutas protegidas rechazan peticiones sin token (401)', async () => {
      const r = await req(BASE, '/api/subscriptions');
      assert.equal(r.status, 401);
    });

    await test('Validaciones de registro rechazan nombre con números, correo inválido y contraseña débil', async () => {
      const badName = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Ana123', email: 'ana@test.com', password: 'Password1', confirm_password: 'Password1' })
      });
      assert.equal(badName.status, 400);

      const badEmail = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Ana García', email: 'correo-invalido', password: 'Password1', confirm_password: 'Password1' })
      });
      assert.equal(badEmail.status, 400);

      const weakPass = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Ana García', email: 'ana@test.com', password: 'password', confirm_password: 'password' })
      });
      assert.equal(weakPass.status, 400);

      const mismatch = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Ana García', email: 'ana@test.com', password: 'Password1', confirm_password: 'Password2' })
      });
      assert.equal(mismatch.status, 400);
    });

    let tokenA = '';
    let tokenB = '';

    await test('Registro de Usuario A y bloqueo de correo duplicado (409)', async () => {
      const r = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Ana García', email: 'ana@test.com', password: 'Password1', confirm_password: 'Password1' })
      });
      assert.equal(r.status, 201);
      assert.ok(r.json.token);
      assert.equal(r.json.user.email, 'ana@test.com');
      tokenA = r.json.token;

      const dup = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Otra Ana', email: 'ANA@test.com', password: 'Password1', confirm_password: 'Password1' })
      });
      assert.equal(dup.status, 409);
    });

    await test('Registro de Usuario B y verificación de login con contraseña incorrecta (401)', async () => {
      const r = await req(BASE, '/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Carlos López', email: 'carlos@test.com', password: 'MiPassword9', confirm_password: 'MiPassword9' })
      });
      assert.equal(r.status, 201);
      tokenB = r.json.token;

      const badLogin = await req(BASE, '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: 'carlos@test.com', password: 'WrongPassword1' })
      });
      assert.equal(badLogin.status, 401);
    });

    await test('Validaciones de suscripción bloquean precios negativos, letras, cero, fechas falsas y HTML', async () => {
      const authH = { Authorization: `Bearer ${tokenA}` };
      const baseSub = {
        name: 'Netflix',
        category: 'Streaming',
        amount: 219,
        currency: 'MXN',
        billing_cycle: 'monthly',
        next_payment: '2026-12-20',
        status: 'active',
        notes: ''
      };

      for (const badAmount of [-50, 0, 'abc', '12.345', '100e2']) {
        const r = await req(BASE, '/api/subscriptions', {
          method: 'POST',
          headers: authH,
          body: JSON.stringify({ ...baseSub, amount: badAmount })
        });
        assert.equal(r.status, 400, `Debió rechazar monto inválido: ${badAmount}`);
      }

      const badDate = await req(BASE, '/api/subscriptions', {
        method: 'POST',
        headers: authH,
        body: JSON.stringify({ ...baseSub, next_payment: '2026-02-31' })
      });
      assert.equal(badDate.status, 400);

      const badNotes = await req(BASE, '/api/subscriptions', {
        method: 'POST',
        headers: authH,
        body: JSON.stringify({ ...baseSub, notes: '<script>alert(1)</script>' })
      });
      assert.equal(badNotes.status, 400);
    });

    let subIdA = '';
    await test('Aislamiento multiusuario: Usuario A crea suscripción y Usuario B NO puede verla ni editarla', async () => {
      const rCreate = await req(BASE, '/api/subscriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          name: 'Spotify Duo',
          category: 'Música',
          amount: 169.5,
          currency: 'MXN',
          billing_cycle: 'monthly',
          next_payment: '2026-12-15',
          status: 'active',
          notes: 'Cuenta de Ana'
        })
      });
      assert.equal(rCreate.status, 201);
      subIdA = rCreate.json.data.id;

      const listA = await req(BASE, '/api/subscriptions', { headers: { Authorization: `Bearer ${tokenA}` } });
      const listB = await req(BASE, '/api/subscriptions', { headers: { Authorization: `Bearer ${tokenB}` } });
      assert.equal(listA.json.data.length, 1);
      assert.equal(listB.json.data.length, 0);

      // Usuario B intenta modificar la suscripción de Usuario A -> 403
      const hijack = await req(BASE, `/api/subscriptions/${subIdA}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({
          name: 'Hackeado',
          category: 'Otros',
          amount: 10,
          currency: 'MXN',
          billing_cycle: 'monthly',
          next_payment: '2026-12-15',
          status: 'active'
        })
      });
      assert.equal(hijack.status, 403);
    });

    await test('Validaciones de ajustes rechazan presupuesto negativo y días con decimales o fuera de rango', async () => {
      const authH = { Authorization: `Bearer ${tokenA}` };
      const negBud = await req(BASE, '/api/settings', {
        method: 'PUT',
        headers: authH,
        body: JSON.stringify({ monthly_budget: -100 })
      });
      assert.equal(negBud.status, 400);

      const decDays = await req(BASE, '/api/settings', {
        method: 'PUT',
        headers: authH,
        body: JSON.stringify({ alert_days: 5.5 })
      });
      assert.equal(decDays.status, 400);

      const okSet = await req(BASE, '/api/settings', {
        method: 'PUT',
        headers: authH,
        body: JSON.stringify({ base_currency: 'USD', monthly_budget: 300, alert_days: 7 })
      });
      assert.equal(okSet.status, 200);
      assert.equal(okSet.json.data.base_currency, 'USD');
    });

    await test('Pago atómico, cambio de contraseña y cierre de sesión (logout invalida token)', async () => {
      const authH = { Authorization: `Bearer ${tokenA}` };
      const pay = await req(BASE, `/api/subscriptions/${subIdA}/pay`, {
        method: 'POST',
        headers: authH,
        body: JSON.stringify({ paid_at: '2026-12-07' })
      });
      assert.equal(pay.status, 201);
      assert.equal(pay.json.data.subscription.next_payment, '2027-01-15');

      const prof = await req(BASE, '/api/auth/profile', {
        method: 'PUT',
        headers: authH,
        body: JSON.stringify({
          name: 'Ana María García',
          current_password: 'Password1',
          new_password: 'NewPassword2',
          confirm_new_password: 'NewPassword2'
        })
      });
      assert.equal(prof.status, 200);
      assert.equal(prof.json.user.name, 'Ana María García');

      const lo = await req(BASE, '/api/auth/logout', { method: 'POST', headers: authH });
      assert.equal(lo.status, 200);

      const afterLogout = await req(BASE, '/api/auth/me', { headers: authH });
      assert.equal(afterLogout.status, 401);
    });

    await test('Manejo de errores: JSON mal formado devuelve 400 sin caer el servidor', async () => {
      const res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{mal-json'
      });
      assert.equal(res.status, 400);
    });

    console.log(`\nTodas las pruebas pasaron correctamente (${passed}/${passed}).\n`);
  } finally {
    server.close();
    const activeDb = getDb();
    if (activeDb) await activeDb.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tempDb + suffix); } catch {}
    }
  }
}

run().catch((err) => {
  console.error('\nFallo en pruebas:', err);
  process.exit(1);
});
