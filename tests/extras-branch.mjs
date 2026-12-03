// Testes das melhorias da branch `melhorias-recomendadas` (não cobertas pela suíte principal).
// Uso: node tests/extras-branch.mjs

import { createServer } from '../src/server.js';
import { openDatabase } from '../src/db.js';

let total = 0;
let falhas = 0;
const ok = (cond, nome, det) => {
  total++;
  if (!cond) { falhas++; console.log(`  ✗ ${nome}`, det ? JSON.stringify(det)?.slice(0, 400) : ''); }
  else console.log(`  ✓ ${nome}`);
};

async function api(base, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, headers: res.headers };
}

async function sobe(cfg = null, env = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  const app = createServer({ db: openDatabase(':memory:'), cfg });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  return { app, base, restore() { process.env = saved; } };
}

async function main() {
  // =================== PARTE 1: sem auth (default) ===================
  console.log('\nParte 1: auditoria, idempotência por cliente, token seguro, headers');
  let { app, base } = await sobe(null, { WORKHUB_CORS_ORIGIN: 'https://exemplo.test' });
  try {
    const u = await api(base, 'POST', '/unidades', { nome: 'U' });
    const s = await api(base, 'POST', '/salas', { unidadeId: u.body.id, nome: 'S', capacidade: 5 });

    // token seguro
    const c1 = await api(base, 'POST', '/clientes', { nome: 'A', email: 'a@x.test' });
    ok(typeof c1.body?.token === 'string' && c1.body.token.length >= 32, 'POST /clientes retorna token uma vez', { hasToken: !!c1.body?.token });
    const clienteA = c1.body.id;
    const tokenA = c1.body.token;
    const g = await api(base, 'GET', `/clientes/${clienteA}`);
    ok(g.body && !('token' in g.body), 'GET /clientes/:id NÃO expõe token', g.body);
    const c2 = await api(base, 'POST', '/clientes', { nome: 'B' });
    const clienteB = c2.body.id;

    const salaId = s.body.id;

    // auditoria CRIADA
    const r = await api(base, 'POST', '/reservas', { clienteId: clienteA, salaId, inicio: '2027-01-10T09:00:00Z', fim: '2027-01-10T10:00:00Z', participantes: 2 });
    const rid = r.body.id;
    let ev = await api(base, 'GET', `/reservas/${rid}/eventos`);
    ok(r.status === 201 && ev.body?.length === 1 && ev.body[0].tipo === 'CRIADA', 'evento CRIADA registrado', ev);

    // CANCELADA
    await api(base, 'POST', `/reservas/${rid}/cancelar`);
    ev = await api(base, 'GET', `/reservas/${rid}/eventos`);
    ok(ev.body?.length === 2 && ev.body[1].tipo === 'CANCELADA', 'evento CANCELADA registrado', ev);

    // REALIZADA
    const r2 = await api(base, 'POST', '/reservas', { clienteId: clienteA, salaId, inicio: '2027-01-11T09:00:00Z', fim: '2027-01-11T10:00:00Z', participantes: 1 });
    await api(base, 'POST', `/reservas/${r2.body.id}/realizar`);
    ev = await api(base, 'GET', `/reservas/${r2.body.id}/eventos`);
    ok(ev.body?.some((e) => e.tipo === 'REALIZADA'), 'evento REALIZADA registrado', ev);

    // idempotência por cliente + payload hash
    const key = 'chave-x';
    const p1 = { clienteId: clienteA, salaId, inicio: '2027-02-10T09:00:00Z', fim: '2027-02-10T10:00:00Z', participantes: 1 };
    const a1 = await api(base, 'POST', '/reservas', p1, { 'Idempotency-Key': key });
    const a2 = await api(base, 'POST', '/reservas', p1, { 'Idempotency-Key': key });
    ok(a1.status === 201 && a2.status === 200 && a1.body.id === a2.body.id, 'mesma chave+payload -> replay', { a1: a1.status, a2: a2.status });

    const a3 = await api(base, 'POST', '/reservas', { ...p1, participantes: 2 }, { 'Idempotency-Key': key });
    ok(a3.status === 422 && a3.body?.erro?.codigo === 'IDEMPOTENCY_KEY_REUSE', 'mesma chave + payload diferente -> 422', a3);

    // escopo por cliente: cliente B pode usar a MESMA chave independente
    const b1 = await api(base, 'POST', '/reservas', { ...p1, clienteId: clienteB, inicio: '2027-02-11T09:00:00Z', fim: '2027-02-11T10:00:00Z' }, { 'Idempotency-Key': key });
    ok(b1.status === 201 && b1.body.id !== a1.body.id, 'chave idempotente escopada por cliente', { b1: b1.status });

    // security headers + CORS + preflight
    const h = await api(base, 'GET', '/saude');
    ok(h.headers.get('x-content-type-options') === 'nosniff', 'header X-Content-Type-Options', h.headers.get('x-content-type-options'));
    ok(h.headers.get('x-frame-options') === 'DENY', 'header X-Frame-Options', h.headers.get('x-frame-options'));
    ok(h.headers.get('cache-control') === 'no-store', 'header Cache-Control no-store', h.headers.get('cache-control'));
    ok(h.headers.get('access-control-allow-origin') === 'https://exemplo.test', 'CORS origin', h.headers.get('access-control-allow-origin'));
    const preflight = await fetch(base + '/reservas', { method: 'OPTIONS' });
    ok(preflight.status === 204, 'CORS preflight OPTIONS -> 204', preflight.status);

    // OpenAPI
    const spec = await api(base, 'GET', '/openapi.json');
    ok(spec.status === 200 && spec.body?.openapi && spec.body?.paths?.['/reservas'], 'GET /openapi.json', spec.body?.openapi);
  } finally {
    await app.close();
  }

  // =================== PARTE 2: auth ativa ===================
  console.log('\nParte 2: autenticação + autorização (WORKHUB_AUTH_REQUIRED=1)');
  const ADMIN = 'admin-secret-token';
  ({ app, base } = await sobe({ required: true, adminToken: ADMIN }));
  try {
    // admin cria unidade/sala
    let r = await api(base, 'POST', '/unidades', { nome: 'U' });
    ok(r.status === 401, 'admin endpoint sem token -> 401', r);

    r = await api(base, 'POST', '/unidades', { nome: 'U' }, { authorization: `Bearer ${ADMIN}` });
    ok(r.status === 201, 'admin com token -> 201', r);
    const unidadeId = r.body.id;

    // cadastro de cliente exige admin quando auth ativa
    r = await api(base, 'POST', '/clientes', { nome: 'Cli' });
    ok(r.status === 401, 'cadastrar cliente sem admin -> 401', r);

    r = await api(base, 'POST', '/clientes', { nome: 'Cli' }, { authorization: `Bearer ${ADMIN}` });
    ok(r.status === 201 && r.body.token, 'admin cadastra cliente + recebe token', r);
    const clienteId = r.body.id;
    const clientToken = r.body.token;

    r = await api(base, 'POST', '/salas', { unidadeId, nome: 'S', capacidade: 3 }, { authorization: `Bearer ${ADMIN}` });
    const salaId = r.body.id;

    // reserva exige auth
    r = await api(base, 'POST', '/reservas', { clienteId, salaId, inicio: '2027-03-10T09:00:00Z', fim: '2027-03-10T10:00:00Z', participantes: 1 });
    ok(r.status === 401, 'reserva sem token -> 401', r);

    // cliente só reserva para si (clienteId forçado pelo token)
    r = await api(base, 'POST', '/reservas', { clienteId: 999999, salaId, inicio: '2027-03-10T09:00:00Z', fim: '2027-03-10T10:00:00Z', participantes: 1 }, { authorization: `Bearer ${clientToken}` });
    ok(r.status === 201 && r.body.clienteId === clienteId, 'clienteId forçado pelo token', r);
    const reservaId = r.body.id;

    // não vê reserva de outro cliente (não há outro; usa id inexistente)
    r = await api(base, 'GET', `/reservas/${reservaId}`, undefined, { authorization: `Bearer ${ADMIN}` });
    ok(r.status === 200, 'admin vê qualquer reserva', r);

    // token inválido
    r = await api(base, 'GET', `/reservas/${reservaId}`, undefined, { authorization: 'Bearer invalido' });
    ok(r.status === 401, 'token inválido -> 401', r);

    // marcar REALIZADA exige admin
    r = await api(base, 'POST', `/reservas/${reservaId}/realizar`, undefined, { authorization: `Bearer ${clientToken}` });
    ok(r.status === 401, 'realizar com token de cliente -> 401', r);
    r = await api(base, 'POST', `/reservas/${reservaId}/realizar`, undefined, { authorization: `Bearer ${ADMIN}` });
    ok(r.status === 200 && r.body.situacao === 'REALIZADA', 'realizar com admin -> 200', r);

    // relatório global exige admin
    r = await api(base, 'GET', `/relatorios/salas/reservas?de=2027-01-01T00:00:00Z&ate=2028-01-01T00:00:00Z`, undefined, { authorization: `Bearer ${clientToken}` });
    ok(r.status === 401, 'relatório com token de cliente -> 401', r);
  } finally {
    await app.close();
  }

  console.log(`\nTOTAL extras: ${total - falhas}/${total} OK, ${falhas} falha(s)`);
  if (falhas > 0) process.exit(1);
}

main().catch((e) => { console.error('Erro fatal:', e); process.exit(1); });
