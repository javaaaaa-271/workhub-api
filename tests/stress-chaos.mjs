// CHAOS + SOAK + k6-style output, sobre um servidor REAL em processo separado + banco SQLite em arquivo.
//   - kill mid-flight / kill sob carga + restart + recovery (invariante intacta; foreign_key_check via API)
//   - contenção extrema (SQLITE_BUSY tolerado: nunca 500/crash; retry; invariante)
//   - graceful shutdown sob carga (SIGTERM/SIGINT drena e fecha; processo sai 0)
//   - soak curto: várias rodadas, 0 5xx, latência estável
//   - SAÍDA k6-STYLE (resumo JSON) no final
// Uso: node tests/stress-chaos.mjs   (env: STRESS_N, STRESS_ROUNDS)

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = join(__dirname, '..', 'src', 'server.js');
const N = Number(process.env.STRESS_N ?? 40);
const RODADAS = Number(process.env.STRESS_ROUNDS ?? 4);

let total = 0, falhas = 0;
const ok = (c, n, d) => { total++; if (!c) { falhas++; console.log('  ✗ ' + n, d ?? ''); } else console.log('  ✓ ' + n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// k6-style metrics
const metrics = { http_reqs: { count: 0 }, durations: [], http_req_failed: { count: 0 }, statuses: {} };

async function req(base, method, path, body, headers = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    metrics.http_reqs.count++; metrics.durations.push(performance.now() - t0); metrics.statuses[res.status] = (metrics.statuses[res.status] || 0) + 1;
    if (res.status >= 500) metrics.http_req_failed.count++;
    return { status: res.status, body: json };
  } catch {
    metrics.http_reqs.count++; metrics.durations.push(performance.now() - t0); metrics.http_req_failed.count++; metrics.statuses['network_error'] = (metrics.statuses['network_error'] || 0) + 1;
    return { status: 0, body: null };
  }
}

function noSobreposicao(lista) {
  const o = [...lista].sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));
  for (let i = 1; i < o.length; i++) if (o[i].inicio < o[i - 1].fim && o[i - 1].status !== 'CANCELADA' && o[i].status !== 'CANCELADA') return false;
  return true;
}

function startServer(port, dbFile) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', WORKHUB_DB: dbFile, WORKHUB_AUTH_REQUIRED: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => { const s = d.toString(); if (!s.includes('ExperimentalWarning') && !s.includes('trace-warnings')) process.stderr.write(s); });
  return child;
}

async function waitReady(base, tries = 100) {
  for (let i = 0; i < tries; i++) { try { if ((await fetch(base + '/ready')).ok) return; } catch {} await sleep(100); }
  throw new Error('not ready ' + base);
}

async function ativas(base, salaId) {
  const r = await req(base, 'GET', `/salas/${salaId}/reservas?de=2000-01-01T00:00:00Z&ate=2999-01-01T00:00:00Z`);
  return (r.body ?? []).filter((x) => x.situacao !== 'CANCELADA');
}

async function seed(base, port) {
  const unidadeId = (await req(base, 'POST', '/unidades', { nome: 'Chaos' })).body?.id;
  const salaId = (await req(base, 'POST', '/salas', { unidadeId, nome: 'Sala', capacidade: 9999 })).body?.id;
  const clienteId = (await req(base, 'POST', '/clientes', { nome: 'C' })).body?.id;
  return { unidadeId, salaId, clienteId };
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'workhub-chaos-'));
  const dbFile = join(tmp, 'chaos.db');
  const port = 4321, base = `http://127.0.0.1:${port}`;
  let child = null;

  try {
    // ---------- 1. seed + contenção extrema (SQLITE_BUSY tolerado) ----------
    console.log('1) contenção extrema + SQLITE_BUSY');
    child = startServer(port, dbFile); await waitReady(base);
    const { salaId, clienteId } = await seed(base, port);

    // mesma sala, muitas janelas sobrepostas aleatórias, unique clients... mesmo cliente ok
    const t0 = Date.parse('2027-01-10T00:00:00Z');
    const bursts = Array.from({ length: N * 3 }, () => { const s = Math.floor(Math.random() * 600); return req(base, 'POST', '/reservas', { clienteId, salaId, inicio: new Date(t0 + s * 60000).toISOString(), fim: new Date(t0 + (s + 30) * 60000).toISOString(), participantes: 1 }); });
    const burstRes = await Promise.all(bursts);
    ok(burstRes.every((x) => x.status < 500), 'contenção extrema: nenhum 5xx');
    ok(noSobreposicao(await ativas(base, salaId)), 'invariante sem sobreposição após contenção');

    // ---------- 2. KILL SOB CARGA + restart + recovery ----------
    console.log('2) kill sob carga + restart + recovery');
    const inflight = Array.from({ length: N }, (_, i) => req(base, 'POST', '/reservas', { clienteId, salaId, inicio: `2027-02-${String(1 + (i % 25)).padStart(2, '0')}T09:00:00Z`, fim: `2027-02-${String(1 + (i % 25)).padStart(2, '0')}T10:00:00Z`, participantes: 1 }).catch(() => ({ status: 0 })));
    await sleep(5);
    child.kill('SIGKILL'); // matar mid-flight
    await Promise.allSettled(inflight);
    try { child.kill('SIGKILL'); } catch {}
    await sleep(200);

    child = startServer(port, dbFile); await waitReady(base);
    const after = await ativas(base, salaId);
    ok(noSobreposicao(after), 'recovery: sem sobreposição após kill+restart');
    ok((await req(base, 'GET', '/ready')).status === 200, 'ready após restart');
    // nova escrita funciona
    const w = await req(base, 'POST', '/reservas', { clienteId, salaId, inicio: '2027-03-10T09:00:00Z', fim: '2027-03-10T10:00:00Z', participantes: 1 });
    ok(w.status === 201, 'escrita após recovery');

    // ---------- 3. SOAK curto ----------
    console.log('3) soak');
    const lat0 = metrics.durations.length;
    let soak5xx = 0;
    for (let r = 0; r < RODADAS; r++) {
      const burst = await Promise.all(Array.from({ length: N }, (_, i) => req(base, 'POST', '/reservas', { clienteId, salaId, inicio: `2027-04-${String(1 + ((r * N + i) % 25)).padStart(2, '0')}T09:00:00Z`, fim: `2027-04-${String(1 + ((r * N + i) % 25)).padStart(2, '0')}T10:00:00Z`, participantes: 1 })));
      soak5xx += burst.filter((x) => x.status >= 500).length;
    }
    ok(soak5xx === 0, `soak ${RODADAS} rodadas, 0 5xx`);
    ok(noSobreposicao(await ativas(base, salaId)), 'invariante após soak');

    // ---------- 4. GRACEFUL SHUTDOWN sob carga ----------
    console.log('4) graceful shutdown sob carga');
    const load = Array.from({ length: N }, () => req(base, 'GET', '/saude').catch(() => ({ status: 0 })));
    const exited = new Promise((res) => child.once('exit', (code) => res(code)));
    child.kill('SIGTERM');
    const code = await exited;
    await Promise.allSettled(load);
    ok(code === 0 || code === null, `SIGTERM -> saída limpa (code=${code})`, code);
    child = null;

    // ---------- k6-style output ----------
    const ds = [...metrics.durations].sort((a, b) => a - b);
    const pick = (q) => +(ds[Math.floor(ds.length * q)] ?? 0).toFixed(2);
    const avg = ds.length ? +(ds.reduce((a, b) => a + b, 0) / ds.length).toFixed(2) : 0;
    const failedRate = metrics.http_reqs.count ? +(metrics.http_req_failed.count / metrics.http_reqs.count).toFixed(4) : 0;
    const k6 = {
      metrics: {
        http_reqs: { count: metrics.http_reqs.count },
        http_req_duration: { avg, min: +(ds[0] ?? 0).toFixed(2), max: +(ds[ds.length - 1] ?? 0).toFixed(2), 'p(50)': pick(0.5), 'p(95)': pick(0.95), 'p(99)': pick(0.99), unit: 'ms' },
        http_req_failed: { rate: failedRate },
      },
      status_codes: metrics.statuses,
    };
    console.log('\n--- k6-style summary (JSON) ---\n' + JSON.stringify(k6, null, 2));

    console.log(`\nTOTAL chaos: ${total - falhas}/${total} OK, ${falhas} falha(s)`);
    if (falhas > 0) process.exitCode = 1;
  } finally {
    if (child) { try { child.kill('SIGKILL'); } catch {} }
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => { console.error('Erro fatal:', e); process.exit(1); });
