// STRESS no projeto do amigo (Express + PostgreSQL, schema GiST), via HTTP externo — NÃO modifica o projeto.
// Adaptado à API DIFERENTE do amigo: snake_case, `termino`, `quantidade_participantes`, `status` (reserva),
// `/health`, `PATCH` cancelar/realizar, `Idempotency-Key` OBRIGATÓRIA, `inicio`/`termino`, `/relatorios/reservas-realizadas`.
//
// Uso: node tests/stress-friend.mjs   (BASE_URL, STRESS_N, STRESS_ROUNDS)
//   precisa do app do amigo rodando (ex.: docker compose up --build -d) e PostgreSQL de pé.

const BASE = (process.env.BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const N = Number(process.env.STRESS_N ?? 40);
const RODADAS = Number(process.env.STRESS_ROUNDS ?? 3);

let total = 0, falhas = 0;
const ok = (c, n, d) => { total++; if (!c) { falhas++; console.log('  ✗ ' + n, d !== undefined ? JSON.stringify(d)?.slice(0, 400) : ''); } else console.log('  ✓ ' + n); };

async function req(method, path, body, headers = {}) {
  try {
    const res = await fetch(BASE + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, body: json };
  } catch (e) { return { status: 0, body: null, err: e.message }; }
}
const post = (p, b, h) => req('POST', p, b, h);
const patch = (p, b) => req('PATCH', p, b);

function noSobreposicao(lista) {
  const o = [...lista].sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));
  for (let i = 1; i < o.length; i++) if (o[i].inicio < o[i - 1].termino && o[i - 1].status !== 'CANCELADA' && o[i].status !== 'CANCELADA') return false;
  return true;
}
let keySeq = 0;
const novaKey = () => `stress-${Date.now()}-${keySeq++}`;

async function reservasDaSala(salaId, inicio, termino) {
  const r = await req('GET', `/salas/${salaId}/reservas?inicio=${encodeURIComponent(inicio)}&termino=${encodeURIComponent(termino)}`);
  return r.body ?? [];
}

async function main() {
  console.log(`\nStress no projeto do amigo @ ${BASE} (N=${N}, rodadas=${RODADAS})\n`);

  // health
  let r = await req('GET', '/health');
  ok(r.status === 200, `GET /health -> ${r.status}`, r);

  // setup (amigo exige endereco e email!)
  const unidadeId = (await post('/unidades', { nome: 'Stress', endereco: 'Rua X, 1' })).body?.id;
  const salaId = (await post('/salas', { unidade_id: unidadeId, nome: 'Sala', capacidade: 9999 })).body?.id;
  ok(unidadeId && salaId, `setup unidade=${unidadeId} sala=${salaId}`, { unidadeId, salaId });

  // ===== A1 várias pessoas ENTRANDO ao mesmo tempo =====
  let regs = await Promise.all(Array.from({ length: N }, (_, i) => post('/clientes', { nome: 'P' + i, email: `p${i}@x.test` })));
  ok(regs.filter((x) => x.status === 201).length === N && regs.every((x) => x.status < 500), `${N} cadastros distintos simultâneos`, regs.reduce((m, x) => ((m[x.status] = (m[x.status] || 0) + 1), m), {}));
  regs = await Promise.all(Array.from({ length: N }, () => post('/clientes', { nome: 'C', email: 'dup@x.test' })));
  ok(regs.filter((x) => x.status === 201).length === 1 && regs.every((x) => x.status < 500), `mesmo e-mail simultâneo -> 1 criado + resto 409, sem 500`, regs.reduce((m, x) => ((m[x.status] = (m[x.status] || 0) + 1), m), {}));

  // clientes para reservas
  const ids = (await Promise.all(Array.from({ length: N }, (_, i) => post('/clientes', { nome: 'B' + i, email: `b${i}@x.test` })))).map((x) => x.body?.id);

  // ===== A2 tempestade idêntica na mesma sala+horário (CHAVE ÚNICA por req!) =====
  console.log('A2) tempestade idêntica na mesma sala/horário (unique keys)');
  for (let rod = 1; rod <= RODADAS; rod++) {
    const dia = `2027-06-${String(rod).padStart(2, '0')}`;
    const inicio = `${dia}T09:00:00Z`, termino = `${dia}T10:00:00Z`;
    const res = await Promise.all(ids.map((cliente_id) => post('/reservas', { cliente_id, sala_id: salaId, inicio, termino, quantidade_participantes: 1 }, { 'Idempotency-Key': novaKey() })));
    const c201 = res.filter((x) => x.status === 201).length, c409 = res.filter((x) => x.status === 409).length, c5xx = res.filter((x) => x.status >= 500).length;
    const naJanela = (await reservasDaSala(salaId, inicio, termino)).filter((x) => x.status !== 'CANCELADA');
    ok(c201 === 1 && c5xx === 0, `rodada ${rod}: 1 confirmada, resto conflito, 0 5xx`, { c201, c409, c5xx });
    ok(naJanela.length === 1, `rodada ${rod}: 1 ativa no banco`, naJanela.length);
  }

  // ===== A3 janelas sobrepostas adversariais =====
  console.log('A3) janelas sobrepostas');
  const sala2 = (await post('/salas', { unidade_id: unidadeId, nome: 'Adv', capacidade: 9999 })).body?.id;
  const cX = (await post('/clientes', { nome: 'X', email: 'adv@x.test' })).body?.id;
  const t0 = Date.parse('2027-07-10T00:00:00Z');
  const pedidos = Array.from({ length: N }, () => { const s = Math.floor(Math.random() * 600), d = 15 + Math.floor(Math.random() * 120); return { cliente_id: cX, sala_id: sala2, inicio: new Date(t0 + s * 60000).toISOString(), termino: new Date(t0 + (s + d) * 60000).toISOString(), quantidade_participantes: 1 }; });
  const adv = await Promise.all(pedidos.map((p) => post('/reservas', p, { 'Idempotency-Key': novaKey() })));
  const at = await reservasDaSala(sala2, '2027-07-10T00:00:00Z', '2027-07-12T00:00:00Z');
  ok(adv.every((x) => x.status < 500), 'sem 5xx');
  ok(noSobreposicao(at.filter((x) => x.status !== 'CANCELADA')), 'nenhum par confirmado sobreposto');

  // ===== A4 idempotência (amigo: replay; SEM 422 de payload!) =====
  console.log('A4) idempotência (mesma chave)');
  const sala3 = (await post('/salas', { unidade_id: unidadeId, nome: 'Idem', capacidade: 9999 })).body?.id;
  const cI = (await post('/clientes', { nome: 'I', email: 'idem@x.test' })).body?.id;
  const key = 'same-key';
  const p = { cliente_id: cI, sala_id: sala3, inicio: '2027-08-10T09:00:00Z', termino: '2027-08-10T10:00:00Z', quantidade_participantes: 1 };
  const idem = await Promise.all(Array.from({ length: N }, () => post('/reservas', p, { 'Idempotency-Key': key })));
  ok(new Set(idem.map((x) => x.body?.id).filter(Boolean)).size === 1, 'mesma chave N paralelas -> 1 id', idem.reduce((m, x) => ((m[x.status] = (m[x.status] || 0) + 1), m), {}));
  ok((await reservasDaSala(sala3, '2027-08-01T00:00:00Z', '2027-09-01T00:00:00Z')).filter((x) => x.status !== 'CANCELADA').length === 1, '1 reserva no banco');
  // NOTA: amigo NÃO verifica payload-match da chave (não há 422). mesma chave + payload diferente -> replay do que existe.
  const reuse = await post('/reservas', { ...p, quantidade_participantes: 5 }, { 'Idempotency-Key': key });
  console.log(`  (info) mesma chave + payload diferente -> status ${reuse.status} (amigo não bloqueia payload-match)`);

  // ===== A5 corrida cancelar × cancelar + cancelar × reservar =====
  console.log('A5) corridas');
  const sala4 = (await post('/salas', { unidade_id: unidadeId, nome: 'Corr', capacidade: 9999 })).body?.id;
  const j = { inicio: '2027-09-10T09:00:00Z', termino: '2027-09-10T10:00:00Z' };
  const rid = (await post('/reservas', { cliente_id: cI, sala_id: sala4, ...j, quantidade_participantes: 1 }, { 'Idempotency-Key': novaKey() })).body?.id;
  const dupCancel = await Promise.all(Array.from({ length: 5 }, () => patch(`/reservas/${rid}/cancelar`)));
  ok(dupCancel.every((x) => x.status === 200 && x.body?.status === 'CANCELADA'), 'cancelar×cancelar -> 200', dupCancel.reduce((m, x) => ((m[x.status] = (m[x.status] || 0) + 1), m), {}));
  const naJ = (await reservasDaSala(sala4, j.inicio, j.termino)).filter((x) => x.status !== 'CANCELADA');
  ok(naJ.length === 0, 'cancelada libera horário');

  // ===== relatório =====
  const rel = await req('GET', `/relatorios/reservas-realizadas?inicio=2027-01-01T00:00:00Z&termino=2028-01-01T00:00:00Z`);
  ok(rel.status === 200 && Array.isArray(rel.body?.resultados), 'GET /relatorios/reservas-realizadas', rel.status);

  // ===== invariante + ANTI-DDoS honesto =====
  ok(noSobreposicao((await reservasDaSala(salaId, '2027-01-01T00:00:00Z', '2029-01-01T00:00:00Z')).filter((x) => x.status !== 'CANCELADA')), 'invariante sem sobreposição');
  console.log('  (nota) projeto do amigo NÃO tem rate-limit/anti-DDoS nem auth de app; mas usa PostgreSQL com EXCLUDE USING GIST + trigger FOR SHARE + UNIQUE(idempotency_key).');

  console.log(`\nTOTAL stress-friend: ${total - falhas}/${total} OK, ${falhas} falha(s)`);
  if (falhas > 0) process.exit(1);
}

main().catch((e) => { console.error('Erro fatal:', e); process.exit(1); });
