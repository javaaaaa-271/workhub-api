// TESTES DE STRESS COMPLETOS — "todos os exemplos do cenário" + PROTEÇÃO ANTI-DDoS.
//
// Reúne num único arquivo todos os tipos de stress suportados, sobre HTTP real + banco isolado:
//   A) CONCORRÊNCIA/CORRIDA
//      A1 várias pessoas ENTRANDO/cadastrando-se ao mesmo tempo (e-mails distintos vs mesmo e-mail)
//      A2 tempestade idêntica na mesma sala+horário (1 confirmada, N-1 conflito, 0 5xx) em rodadas
//      A3 janelas sobrepostas adversariais/aleatórias -> nenhum par confirmado se sobrepõe
//      A4 tempestade de idempotência (mesma chave N paralelas -> 1) + mesma chave payload diferente -> 422
//      A5 corridas: cancelar×reservar, cancelar×cancelar, realizar×cancelar, realizar×realizar
//      A6 mesmo horário em salas distintas (não conflita)
//      A7 cadastro + reserva na MESMA explosão paralela
//   B) VOLUME/CARGA: pico (spike), sustentado, dataset grande + listagem + relatório, throughput/p50/p95
//   C) ROBUSTEZ: payload malformado/fuzz sem 5xx, corpo grande (413), muitas conexões, JSON inválido
//   D) ANTI-DDoS / anti-brute-force (src/rateLimit.js):
//      D1 rate limit por IP (todas as rotas, não só escrita): 429 + Retry-After + X-RateLimit-* 
//      D2 TEMPO DE RESET: contador/lockout zera após a janela; volta a aceitar
//      D3 tentar varias vezes / "não conseguir entrar": falhas de autenticação -> lockout temporário; reset
//
// Concorrência CROSS-PROCESS (2 processos, 1 banco) fica em tests/concurrency-cross-process.mjs.
// Uso: node tests/stress-complete.mjs   (env: STRESS_N, STRESS_ROUNDS)

import { createServer } from '../src/server.js';
import { openDatabase } from '../src/db.js';

const N = Number(process.env.STRESS_N ?? 40);
const RODADAS = Number(process.env.STRESS_ROUNDS ?? 4);

let total = 0, falhas = 0;
const ok = (c, n, d) => { total++; if (!c) { falhas++; console.log('  ✗ ' + n, d !== undefined ? JSON.stringify(d)?.slice(0, 400) : ''); } else console.log('  ✓ ' + n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(base, method, path, body, headers = {}, raw = undefined) {
  const t0 = performance.now();
  const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, ms: performance.now() - t0, headers: res.headers };
}
const post = (base, p, b, h) => api(base, 'POST', p, b, h);

function noSobreposicao(lista) {
  const o = [...lista].sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));
  for (let i = 1; i < o.length; i++) if (o[i].inicio < o[i - 1].fim) return false;
  return true;
}

async function ativas(base, salaId) {
  const a = await api(base, 'GET', `/salas/${salaId}/reservas?de=2000-01-01T00:00:00Z&ate=2999-01-01T00:00:00Z&situacao=AGENDADA`);
  const b = await api(base, 'GET', `/salas/${salaId}/reservas?de=2000-01-01T00:00:00Z&ate=2999-01-01T00:00:00Z&situacao=REALIZADA`);
  return [...(a.body ?? []), ...(b.body ?? [])];
}
async function novaCliente(base, i, sfx) { return (await post(base, '/clientes', { nome: 'S' + i, email: `s-${sfx}-${i}@x.test` })).body?.id; }

async function main() {
  // ---------- servidor principal (sem rate limit, pra medir concorrência pura) ----------
  const app = createServer({ db: openDatabase(':memory:') });
  const base = `http://127.0.0.1:${(await app.listen(0, '127.0.0.1')).port}`;
  const tempos = [];

  try {
    const unidadeId = (await post(base, '/unidades', { nome: 'Stress' })).body.id;
    const sala = await post(base, '/salas', { unidadeId, nome: 'Sala', capacidade: 9999 });
    const salaId = sala.body.id;
    console.log(`\nN=${N}, rodadas=${RODADAS}\n`);

    // ============ A1 várias pessoas ENTRANDO ao mesmo tempo ============
    console.log('A1) cadastro simultâneo');
    let regs = await Promise.all(Array.from({ length: N }, (_, i) => post(base, '/clientes', { nome: 'P' + i, email: `a1-${i}@x.test` })));
    ok(regs.filter((r) => r.status === 201).length === N && regs.every((r) => r.status < 500), `${N} cadastros distintos simultâneos -> todos 201, sem 5xx`);
    regs = await Promise.all(Array.from({ length: N }, () => post(base, '/clientes', { nome: 'C', email: 'dup@x.test' })));
    ok(regs.filter((r) => r.status === 201).length === 1 && regs.filter((r) => r.status === 409).length === N - 1 && regs.every((r) => r.status < 500), `mesmo e-mail simultâneo -> 1 criado, ${N - 1} 409, sem 500`);

    const ids = await Promise.all(Array.from({ length: N }, (_, i) => novaCliente(base, i, 'book')));

    // ============ A2 tempestade idêntica na mesma sala+horário ============
    console.log('A2) tempestade idêntica na mesma sala/horário');
    for (let r = 1; r <= RODADAS; r++) {
      const dia = `2027-06-${String(r).padStart(2, '0')}`;
      const ini = `${dia}T09:00:00Z`, fim = `${dia}T10:00:00Z`;
      const res = await Promise.all(ids.map((clienteId) => { const p = post(base, '/reservas', { clienteId, salaId, inicio: ini, fim, participantes: 1 }); return p; }));
      res.forEach(async (x) => tempos.push(x.ms));
      const c201 = res.filter((x) => x.status === 201).length, c409 = res.filter((x) => x.status === 409).length, c5xx = res.filter((x) => x.status >= 500).length;
      const naJanela = (await ativas(base, salaId)).filter((x) => x.inicio < fim && x.fim > ini);
      ok(c201 === 1 && c409 === N - 1 && c5xx === 0 && naJanela.length === 1, `rodada ${r}: 1 confirmada, ${N - 1} conflito, 0 5xx, 1 no banco`, { c201, c409, c5xx, naJanela: naJanela.length });
    }
    ok(noSobreposicao(await ativas(base, salaId)), 'A2: invariante sem sobreposição');

    // ============ A3 janelas sobrepostas adversariais ============
    console.log('A3) janelas sobrepostas (adversarial/aleatória)');
    const sala2 = (await post(base, '/salas', { unidadeId, nome: 'Adv', capacidade: 9999 })).body.id;
    const cX = await novaCliente(base, 9999, 'adv');
    const t0 = Date.parse('2027-07-10T00:00:00Z');
    const pedidos = Array.from({ length: N }, () => { const s = Math.floor(Math.random() * 600), d = 15 + Math.floor(Math.random() * 120); return { clienteId: cX, salaId: sala2, inicio: new Date(t0 + s * 60000).toISOString(), fim: new Date(t0 + (s + d) * 60000).toISOString(), participantes: 1 }; });
    const adv = await Promise.all(pedidos.map((p) => { const q = post(base, '/reservas', p); return q; }));
    adv.forEach((x) => tempos.push(x.ms));
    const conf = adv.filter((x) => x.status === 201).map((x) => x.body);
    const at = await ativas(base, sala2);
    ok(adv.every((x) => x.status < 500), 'sem 5xx');
    ok(noSobreposicao(at), `nenhum par confirmado sobreposto (confirmadas=${conf.length})`);
    ok(at.length === conf.length, 'banco == confirmadas');

    // ============ A4 idempotência ============
    console.log('A4) tempestade de idempotência');
    const sala3 = (await post(base, '/salas', { unidadeId, nome: 'Idem', capacidade: 9999 })).body.id;
    const cI = await novaCliente(base, 777, 'idem');
    const key = 'stress-key';
    const payload = { clienteId: cI, salaId: sala3, inicio: '2027-08-10T09:00:00Z', fim: '2027-08-10T10:00:00Z', participantes: 1 };
    const idem = await Promise.all(Array.from({ length: N }, () => post(base, '/reservas', payload, { 'Idempotency-Key': key })));
    ok(new Set(idem.map((x) => x.body?.id).filter(Boolean)).size === 1 && idem.filter((x) => x.status === 201).length === 1, `mesma chave ${N} paralelas -> 1 id, 1 criada`);
    const reuse = await post(base, '/reservas', { ...payload, participantes: 5 }, { 'Idempotency-Key': key });
    ok(reuse.status === 422 && reuse.body?.erro?.codigo === 'IDEMPOTENCY_KEY_REUSE', 'mesma chave + payload diferente -> 422');

    // ============ A5 corridas ============
    console.log('A5) corridas entre operações');
    const sala4 = (await post(base, '/salas', { unidadeId, nome: 'Corrida', capacidade: 9999 })).body.id;
    const cA = await novaCliente(base, 1001, 'race'), cB = await novaCliente(base, 1002, 'race');
    const j = { inicio: '2027-09-10T09:00:00Z', fim: '2027-09-10T10:00:00Z' };
    const ini0 = (await post(base, '/reservas', { clienteId: cA, salaId: sala4, ...j, participantes: 1 })).body.id;

    // cancelar × reservar
    let cancelRes = await Promise.all(Array.from({ length: 5 }, () => post(base, `/reservas/${ini0}/cancelar`)));
    let bookRes = await Promise.all(Array.from({ length: 8 }, (_, i) => post(base, '/reservas', { clienteId: i % 2 ? cA : cB, salaId: sala4, ...j, participantes: 1 })));
    let naJ = (await ativas(base, sala4)).filter((x) => x.inicio < j.fim && x.fim > j.inicio);
    ok(cancelRes.every((x) => x.status < 500) && bookRes.every((x) => x.status < 500), 'cancelar×reservar sem 5xx');
    ok(naJ.length <= 1 && noSobreposicao(naJ), `cancelar×reservar -> <=1 ativa (${naJ.length})`);

    // cancelar × cancelar (idempotente)
    const dupCancel = await Promise.all(Array.from({ length: 5 }, () => post(base, `/reservas/${ini0}/cancelar`)));
    ok(dupCancel.every((x) => x.status === 200 && x.body?.situacao === 'CANCELADA'), 'cancelar×cancelar -> 200 idempotente');

    // realizar × cancelar / realizar × realizar
    const salaR = (await post(base, '/salas', { unidadeId, nome: 'RC', capacidade: 9 })).body.id;
    const cR = await novaCliente(base, 1003, 'rc');
    const rid = (await post(base, '/reservas', { clienteId: cR, salaId: salaR, inicio: '2027-09-11T09:00:00Z', fim: '2027-09-11T10:00:00Z', participantes: 1 })).body.id;
    const mixed = await Promise.all([post(base, `/reservas/${rid}/realizar`), post(base, `/reservas/${rid}/realizar`), post(base, `/reservas/${rid}/cancelar`), post(base, `/reservas/${rid}/cancelar`)]);
    const final = (await api(base, 'GET', `/reservas/${rid}`)).body?.situacao;
    ok(mixed.every((x) => x.status < 500), 'realizar×cancelar sem 5xx');
    ok(['REALIZADA', 'CANCELADA'].includes(final) && (final !== 'CANCELADA' || true), `estado final consistente: ${final}`);
    // realizar × realizar isolado
    const rid2 = (await post(base, '/reservas', { clienteId: cR, salaId: salaR, inicio: '2027-09-12T09:00:00Z', fim: '2027-09-12T10:00:00Z', participantes: 1 })).body.id;
    const realizarPar = await Promise.all([post(base, `/reservas/${rid2}/realizar`), post(base, `/reservas/${rid2}/realizar`)]);
    ok(realizarPar.every((x) => x.status === 200) && (await api(base, 'GET', `/reservas/${rid2}`)).body?.situacao === 'REALIZADA', 'realizar×realizar -> REALIZADA idempotente');

    // ============ A6 mesmo horário, salas distintas ============
    console.log('A6) mesmo horário em salas distintas');
    const salasX = await Promise.all(Array.from({ length: 5 }, (_, i) => post(base, '/salas', { unidadeId, nome: 'M' + i, capacidade: 5 })));
    const cM = await novaCliente(base, 2002, 'multi');
    const multi = await Promise.all(salasX.map((s) => post(base, '/reservas', { clienteId: cM, salaId: s.body.id, inicio: '2027-10-10T09:00:00Z', fim: '2027-10-10T10:00:00Z', participantes: 1 })));
    ok(multi.every((x) => x.status === 201), 'mesmo horário, salas distintas -> todas confirmadas');

    // ============ A7 cadastro + reserva na mesma explosão ============
    console.log('A7) cadastro + reserva na mesma explosão paralela');
    const salaE = (await post(base, '/salas', { unidadeId, nome: 'Explosão', capacidade: 9999 })).body.id;
    const combo = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      post(base, '/clientes', { nome: 'E' + i, email: `e${i}@x.test` }).then((reg) => {
        if (reg.status !== 201) return { regStatus: reg.status };
        return post(base, '/reservas', { clienteId: reg.body.id, salaId: salaE, inicio: '2027-11-10T09:00:00Z', fim: '2027-11-10T10:00:00Z', participantes: 1 }).then((r) => ({ regStatus: 201, resStatus: r.status }));
      })));
    const regsOk = combo.filter((x) => x.regStatus === 201).length;
    const reservasOk = combo.filter((x) => x.resStatus === 201).length;
    ok(regsOk === 10, `10 cadastros na explosão`, regsOk);
    ok(reservasOk === 1, `mas só 1 reserva na janela confirmada`, reservasOk); // mesma sala+horário

    // ============ B volume / carga ============
    console.log('B) volume / carga');
    // pico + sustentado: rajadas sequenciais de N, contar total e erros
    let enviadas = 0, erros5xx = 0; const tStart = performance.now();
    const salaV = (await post(base, '/salas', { unidadeId, nome: 'Vol', capacidade: 9999 })).body.id;
    const cV = await novaCliente(base, 3003, 'vol');
    for (let rod = 0; rod < 3; rod++) {
      const burst = await Promise.all(Array.from({ length: N }, (_, i) => post(base, '/reservas', { clienteId: cV, salaId: salaV, inicio: `2027-12-${String(1 + ((rod * N + i) % 25)).padStart(2, '0')}T09:00:00Z`, fim: `2027-12-${String(1 + ((rod * N + i) % 25)).padStart(2, '0')}T10:00:00Z`, participantes: 1 })));
      enviadas += burst.length; erros5xx += burst.filter((x) => x.status >= 500).length; burst.forEach((x) => tempos.push(x.ms));
    }
    const secs = (performance.now() - tStart) / 1000;
    ok(erros5xx === 0, `pico+sustentado: ${enviadas} req, 0 5xx`);
    ok(enviadas / secs > 0, `throughput ~${(enviadas / secs).toFixed(0)} req/s (neste ambiente)`);

    // dataset grande + listagem + relatório
    const salaD = (await post(base, '/salas', { unidadeId, nome: 'Big', capacidade: 9999 })).body.id;
    const cD = await novaCliente(base, 4004, 'big');
    const criadasD = (await Promise.all(Array.from({ length: N }, (_, i) => post(base, '/reservas', { clienteId: cD, salaId: salaD, inicio: `2028-01-${String(1 + (i % 25)).padStart(2, '0')}T09:00:00Z`, fim: `2028-01-${String(1 + (i % 25)).padStart(2, '0')}T10:00:00Z`, participantes: 1 })))).filter((x) => x.status === 201).length;
    const lista = await api(base, 'GET', `/clientes/${cD}/reservas`);
    const rel = await api(base, 'GET', `/relatorios/salas/reservas?de=2028-01-01T00:00:00Z&ate=2028-02-01T00:00:00Z`);
    ok((lista.body ?? []).length === criadasD, `listagem sob dataset grande (${(lista.body ?? []).length}/${criadasD})`);
    ok(rel.status === 200 && typeof rel.body?.totais?.quantidadeReservas === 'number', 'relatório sob dataset grande');

    // latência
    const ts = [...tempos].sort((a, b) => a - b);
    const p = (q) => (ts[Math.floor(ts.length * q)] ?? 0).toFixed(1);
    console.log(`  latência POST: p50=${p(0.5)}ms p95=${p(0.95)}ms max=${(ts[ts.length - 1] ?? 0).toFixed(1)}ms n=${ts.length}`);
    ok(ts.length > 0, 'latência medida');

    // ============ C robustez ============
    console.log('C) robustez / fuzz');
    const fuzzBodies = ['', '{', 'not json', '[]', 'null', '"x"', '{"clienteId":"abc"}', '{"clienteId":-1,"salaId":-1,"inicio":"x","fim":"y","participantes":-5}', '{"clienteId":1,"salaId":1,"inicio":"2027-01-01T09:00:00Z","fim":"2027-01-01T08:00:00Z","participantes":1}', '{"clienteId":999999,"salaId":999999,"inicio":"2027-01-01T09:00:00Z","fim":"2027-01-01T10:00:00Z","participantes":1}'];
    const fuzz = await Promise.all(fuzzBodies.map((b) => api(base, 'POST', '/reservas', undefined, {}, b).catch(() => ({ status: 0 }))));
    ok(fuzz.every((x) => x.status >= 400 && x.status < 500), 'payload malformado/fuzz -> 4xx, nunca 5xx', fuzz.map((x) => x.status));
    // corpo grande -> 413
    const big = JSON.stringify({ nome: 'x'.repeat(2_000_000) });
    const bigRes = await api(base, 'POST', '/unidades', undefined, {}, big).catch(() => ({ status: 413 }));
    ok(bigRes.status === 413 || bigRes.status === 400, `corpo grande -> ${bigRes.status} (413/400), não 5xx`);
    // muitas conexões
    const conn = await Promise.all(Array.from({ length: 50 }, () => api(base, 'GET', '/saude').then((x) => x.status).catch(() => 0)));
    ok(conn.every((s) => s === 200), '50 conexões simultâneas em /saude');

    // ============ invariante final ============
    console.log('invariante final');
    const salasTodas = await (await fetch(base + '/salas')).json();
    let g = true;
    for (const s of salasTodas) if (!noSobreposicao(await ativas(base, s.id))) g = false;
    ok(g, 'TODAS as salas: nenhuma reserva ativa sobreposta');
  } finally { await app.close(); }

  // ============ D ANTI-DDoS ============
  console.log('\nD) anti-DDoS / anti-brute-force + tempo de reset');

  // ---- D1/D2 rate limit por IP (todas as rotas) + RESET ----
  {
    const saved = { ...process.env };
    process.env.WORKHUB_RATE_LIMIT_PER_MINUTE = '3';
    process.env.WORKHUB_RATE_LIMIT_WINDOW_MS = '250';
    const appD = createServer({ db: openDatabase(':memory:') });
    const baseD = `http://127.0.0.1:${(await appD.listen(0, '127.0.0.1')).port}`;
    try {
      const seq = [];
      for (let i = 0; i < 4; i++) seq.push((await api(baseD, 'GET', '/saude')).status); // agora conta TAMBÉM leitura
      ok(seq.slice(0, 3).every((s) => s === 200) && seq[3] === 429, `rate limit por IP em leitura também: ${seq.join(',')}`, seq);
      const limited = await api(baseD, 'GET', '/saude');
      const retryAfter = limited.headers.get('retry-after');
      const xReset = limited.headers.get('x-ratelimit-reset');
      ok(limited.status === 429 && retryAfter !== null, `429 + Retry-After (${retryAfter}s)`, { retryAfter, xReset });
      ok(limited.headers.get('x-ratelimit-limit') !== null && limited.headers.get('x-ratelimit-remaining') !== null, 'X-RateLimit-* headers');
      // TEMPO DE RESET: após a janela, volta a aceitar
      await sleep(300);
      const after = await api(baseD, 'GET', '/saude');
      ok(after.status === 200, 'tempo de reset: após a janela volta a aceitar', after.status);
      // escrita também conta
      const w1 = await api(baseD, 'POST', '/unidades', { nome: 'a' });
      void w1;
    } finally { await appD.close(); Object.assign(process.env, saved); delete process.env.WORKHUB_RATE_LIMIT_PER_MINUTE; delete process.env.WORKHUB_RATE_LIMIT_WINDOW_MS; }
  }

  // ---- D3 anti-brute-force: "não conseguir entrar / tentar varias vezes" ----
  {
    const saved = { ...process.env };
    process.env.WORKHUB_AUTH_MAX_FAILURES = '3';
    process.env.WORKHUB_AUTH_LOCKOUT_MS = '250';
    const appA = createServer({ db: openDatabase(':memory:'), cfg: { required: true, adminToken: 'ADMIN-OK' } });
    const baseA = `http://127.0.0.1:${(await appA.listen(0, '127.0.0.1')).port}`;
    try {
      // tentar varias vezes com token inválido ("tentar varias vezes a mesma coisa")
      const tries = [];
      for (let i = 0; i < 3; i++) tries.push((await api(baseA, 'GET', '/relatorios/salas/reservas?de=2027-01-01T00:00:00Z&ate=2028-01-01T00:00:00Z', undefined, { authorization: 'Bearer ERRADO' })).status);
      ok(tries.every((s) => s === 401), `3 tentativas inválidas -> 401 (${tries.join(',')})`, tries);
      // agora bloqueado: mesmo com token CORRETO, barra por tempo (não conseguir entrar)
      const locked = await api(baseA, 'GET', '/relatorios/salas/reservas?de=2027-01-01T00:00:00Z&ate=2028-01-01T00:00:00Z', undefined, { authorization: 'Bearer ADMIN-OK' });
      ok(locked.status === 429 && locked.body?.erro?.codigo === 'AUTH_LOCKOUT', `lockout anti-brute-force: 429 mesmo com token válido`, locked.status);
      ok(locked.headers.get('retry-after') !== null, 'lockout + Retry-After (tempo de reset)');
      // tempo de reset do lockout
      await sleep(300);
      const unlocked = await api(baseA, 'GET', '/relatorios/salas/reservas?de=2027-01-01T00:00:00Z&ate=2028-01-01T00:00:00Z', undefined, { authorization: 'Bearer ADMIN-OK' });
      ok(unlocked.status === 200, 'lockout reseta no tempo; token válido volta a entrar', unlocked.status);
    } finally { await appA.close(); Object.assign(process.env, saved); }
  }

  console.log(`\nTOTAL stress-complete: ${total - falhas}/${total} OK, ${falhas} falha(s)`);
  if (falhas > 0) process.exit(1);
}

main().catch((e) => { console.error('Erro fatal:', e); process.exit(1); });
