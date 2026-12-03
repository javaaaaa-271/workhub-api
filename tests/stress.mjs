// TESTES DE STRESS / SOBREVIVÊNCIA sob concorrência.
//
// Responde a: "sabe fazer mais testes de stress? e especialmente várias pessoas entrando ao mesmo tempo?"
// Sim. Estratégia: fan-out paralelo real (HTTP), requisições adversárias, corridas, e depois
// VERIFICAÇÃO DE INVARIANTE no banco. Mede sucesso/conflito/erro-5xx e latência. Sem dependências.
//
// Cobre DOIS sentidos de "várias pessoas entrando ao mesmo tempo":
//   (a) várias pessoas ENTRANDO/CADASTRANDO-SE simultaneamente (POST /clientes);
//   (b) várias pessoas RESERVANDO a mesma sala/horário simultaneamente.
//
// Uso: node tests/stress.mjs

import { createServer } from '../src/server.js';
import { openDatabase } from '../src/db.js';

const N = Number(process.env.STRESS_N ?? 50);
const RODADAS = Number(process.env.STRESS_ROUNDS ?? 5);

let total = 0, falhas = 0;
const ok = (c, n, d) => { total++; if (!c) { falhas++; console.log('  ✗ ' + n, d !== undefined ? JSON.stringify(d)?.slice(0, 500) : ''); } else console.log('  ✓ ' + n); };

async function api(base, method, path, body, headers = {}) {
  const t0 = performance.now();
  const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, ms: performance.now() - t0 };
}

const post = (base, p, b, h) => api(base, 'POST', p, b, h);

function noSobreposicao(lista) {
  const ord = [...lista].sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));
  for (let i = 1; i < ord.length; i++) if (ord[i].inicio < ord[i - 1].fim) return false;
  return true;
}

async function ativasNaSala(base, salaId) {
  const r = await api(base, 'GET', `/salas/${salaId}/reservas?de=2000-01-01T00:00:00Z&ate=2999-01-01T00:00:00Z&situacao=AGENDADA`);
  const r2 = await api(base, 'GET', `/salas/${salaId}/reservas?de=2000-01-01T00:00:00Z&ate=2999-01-01T00:00:00Z&situacao=REALIZADA`);
  return [...(r.body ?? []), ...(r2.body ?? [])];
}

async function novaCliente(base, i, suffix) {
  const r = await post(base, '/clientes', { nome: `Stress ${i}`, email: `stress-${suffix}-${i}@x.test` });
  return r.body?.id;
}

async function main() {
  const app = createServer({ db: openDatabase(':memory:') });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const u = await post(base, '/unidades', { nome: 'Stress' });
    const unidadeId = u.body.id;

    console.log(`\nConfig: N=${N}, rodadas=${RODADAS}, servidor real em ${base}\n`);

    // =================== (a) VÁRIAS PESSOAS ENTRANDO/CADASTRANDO-SE AO MESMO TEMPO ===================
    console.log('(a) cadastro simultâneo — várias pessoas entrando ao mesmo tempo');

    // distintos (e-mails diferentes): todos devem entrar
    let regs = await Promise.all(Array.from({ length: N }, (_, i) => post(base, '/clientes', { nome: `Pessoa ${i}`, email: `p${i}@x.test` })));
    let criados = regs.filter((r) => r.status === 201).length;
    let erros5xx = regs.filter((r) => r.status >= 500).length;
    ok(criados === N, `${N} cadastros distintos simultâneos -> todos 201`, regs.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {}));
    ok(erros5xx === 0, 'nenhum erro 5xx no cadastro simultâneo');

    // mesmo e-mail em paralelo: no máximo um vence; UNIQUE segura; sem 500
    regs = await Promise.all(Array.from({ length: N }, () => post(base, '/clientes', { nome: 'Colide', email: 'colide@x.test' })));
    const okReg = regs.filter((r) => r.status === 201).length;
    const dupReg = regs.filter((r) => r.status === 409).length;
    ok(okReg === 1 && dupReg === N - 1 && regs.every((r) => r.status < 500), `mesmo e-mail simultâneo: 1 criado, ${N - 1} 409, sem 500`, regs.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {}));

    // =================== (b) VÁRIAS PESSOAS RESERVANDO AO MESMO TEMPO ===================
    console.log('\n(b) reserva simultânea na mesma sala/horário');

    const sala = await post(base, '/salas', { unidadeId, nome: 'Sala Stress', capacidade: 9999 });
    const salaId = sala.body.id;
    const janela = { inicio: '2027-05-10T09:00:00Z', fim: '2027-05-10T10:00:00Z' };

    // clientes pré-registrados
    const ids = await Promise.all(Array.from({ length: N }, (_, i) => novaCliente(base, i, 'book')));

    for (let rodada = 1; rodada <= RODADAS; rodada++) {
      const dia = `2027-06-${String(rodada).padStart(2, '0')}`;
      const ini = `${dia}T09:00:00Z`, fim = `${dia}T10:00:00Z`;

      // N simultâneas, MESMA sala+janela, clientes distintos, sem chave idempotente
      const results = await Promise.all(ids.map((clienteId) => post(base, '/reservas', { clienteId, salaId, inicio: ini, fim, participantes: 1 })));
      const c201 = results.filter((r) => r.status === 201).length;
      const c409 = results.filter((r) => r.status === 409).length;
      const c5xx = results.filter((r) => r.status >= 500).length;

      const ativas = await ativasNaSala(base, salaId);
      const naJanela = ativas.filter((x) => x.inicio === ini.replace('T09:00:00Z', 'T09:00:00.000Z') || (x.inicio <= ini && x.fim >= fim) || (x.inicio < fim && x.fim > ini)).filter((x) => x.inicio < fim && x.fim > ini);

      ok(c201 === 1 && c409 === N - 1 && c5xx === 0, `rodada ${rodada}: N=${N} simultâneas -> 1 confirmada, ${N - 1} conflito, 0 5xx`, results.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {}));
      ok(naJanela.length === 1, `rodada ${rodada}: exatamente 1 reserva ativa na janela no banco`, { naJanela: naJanela.length });
      ok(noSobreposicao(ativas), `rodada ${rodada}: invariante global sem sobreposição na sala`);
    }

    // =================== janelas sobrepostas aleatórias ===================
    console.log('\njanelas sobrepostas (adversarial) na mesma sala');

    const sala2 = await post(base, '/salas', { unidadeId, nome: 'Sala Adversarial', capacidade: 9999 });
    const sala2Id = sala2.body.id;
    const baseDia = '2027-07-10T00:00:00Z';
    const t0 = Date.parse(baseDia);
    const clienteX = await novaCliente(base, 9999, 'adv');

    // N janelas que se sobrepõem em cadeia aleatória
    const pedidos = Array.from({ length: N }, () => {
      const startMin = Math.floor(Math.random() * 600); // 0..600 min
      const durMin = 15 + Math.floor(Math.random() * 120); // 15..135
      const inicio = new Date(t0 + startMin * 60000).toISOString();
      const fim = new Date(t0 + (startMin + durMin) * 60000).toISOString();
      return { clienteId: clienteX, salaId: sala2Id, inicio, fim, participantes: 1 };
    });

    const adv = await Promise.all(pedidos.map((p) => post(base, '/reservas', p)));
    const confirmadas = adv.filter((r) => r.status === 201).map((r) => r.body);
    const ativas2 = await ativasNaSala(base, sala2Id);
    ok(adv.every((r) => r.status < 500), 'sem 5xx em janelas adversariais');
    ok(noSobreposicao(ativas2), `nenhum par confirmado se sobrepõe (confirmadas=${confirmadas.length})`, ativas2.length);
    ok(ativas2.length === confirmadas.length, 'banco == confirmadas', { db: ativas2.length, conf: confirmadas.length });

    // =================== idempotência sob stress ===================
    console.log('\ntempestade de idempotência (mesma chave, N paralelas)');

    const sala3 = await post(base, '/salas', { unidadeId, nome: 'Sala Idem', capacidade: 9999 });
    const sala3Id = sala3.body.id;
    const cIdem = await novaCliente(base, 777, 'idem');
    const key = 'stress-key-1';
    const payload = { clienteId: cIdem, salaId: sala3Id, inicio: '2027-08-10T09:00:00Z', fim: '2027-08-10T10:00:00Z', participantes: 1 };

    const idem = await Promise.all(Array.from({ length: N }, () => post(base, '/reservas', payload, { 'Idempotency-Key': key })));
    const idsRes = new Set(idem.map((r) => r.body?.id).filter(Boolean));
    const criadasIdem = idem.filter((r) => r.status === 201).length;
    ok(idsRes.size === 1, 'mesma chave N paralelas -> mesma reserva (1 id)', { ids: [...idsRes] });
    ok(criadasIdem === 1, `exatamente 1 criada de ${N}`, { criadas: criadasIdem });
    const cnt = await api(base, 'GET', `/salas/${sala3Id}/reservas?de=2027-08-01T00:00:00Z&ate=2027-09-01T00:00:00Z`);
    ok((cnt.body ?? []).length === 1, 'só 1 reserva no banco', cnt.body?.length);

    // =================== corrida cancelar × reservar ===================
    console.log('\ncorrida: cancelar × reservar no mesmo período');

    const sala4 = await post(base, '/salas', { unidadeId, nome: 'Sala Corrida', capacidade: 9999 });
    const sala4Id = sala4.body.id;
    const cA = await novaCliente(base, 1001, 'race');
    const cB = await novaCliente(base, 1002, 'race');

    const j = { inicio: '2027-09-10T09:00:00Z', fim: '2027-09-10T10:00:00Z' };
    const inicial = await post(base, '/reservas', { clienteId: cA, salaId: sala4Id, ...j, participantes: 1 });
    const ridInicial = inicial.body.id;

    // K cancels em paralelo + M tentativas de reservar a mesma janela em paralelo
    const cancels = Array.from({ length: 5 }, () => post(base, `/reservas/${ridInicial}/cancelar`));
    const bookings = Array.from({ length: 8 }, (_, i) => post(base, '/reservas', { clienteId: i % 2 ? cA : cB, salaId: sala4Id, ...j, participantes: 1 }));
    const [cancelRes, bookRes] = await Promise.all([Promise.all(cancels), Promise.all(bookings)]);

    ok(cancelRes.every((r) => r.status < 500), 'cancelamentos em paralelo sem 5xx', cancelRes.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {}));
    ok(bookRes.every((r) => r.status < 500), 'reservas concorrentes sem 5xx');
    const ativas4 = (await ativasNaSala(base, sala4Id)).filter((x) => x.inicio < j.fim && x.fim > j.inicio);
    ok(ativas4.length <= 1 && noSobreposicao(ativas4), `corrida cancelar×reservar -> <=1 ativa na janela (${ativas4.length})`, ativas4.length);

    // cancelar reserva cancelada em paralelo é idempotente
    const dupCancel = await Promise.all(Array.from({ length: 5 }, () => post(base, `/reservas/${ridInicial}/cancelar`)));
    ok(dupCancel.every((r) => r.status === 200 && r.body?.situacao === 'CANCELADA'), 'cancelar já cancelada em paralelo -> 200 idempotente');

    // =================== múltiplas salas ao mesmo tempo ===================
    console.log('\nmesmo horário, salas diferentes (não conflita)');

    const salasX = await Promise.all(Array.from({ length: 5 }, (_, i) => post(base, '/salas', { unidadeId, nome: `Multi ${i}`, capacidade: 5 })));
    const cM = await novaCliente(base, 2002, 'multi');
    const multi = await Promise.all(salasX.map((s) => post(base, '/reservas', { clienteId: cM, salaId: s.body.id, inicio: '2027-10-10T09:00:00Z', fim: '2027-10-10T10:00:00Z', participantes: 1 })));
    ok(multi.every((r) => r.status === 201), 'mesmo horário em salas distintas -> todas confirmadas');

    // =================== latência / throughput ===================
    console.log('\nlatência');

    const tempos = adv.map((r) => r.ms).concat(idem.map((r) => r.ms)).sort((a, b) => a - b);
    const p50 = tempos[Math.floor(tempos.length * 0.5)] ?? 0;
    const p95 = tempos[Math.floor(tempos.length * 0.95)] ?? 0;
    const pmax = tempos[tempos.length - 1] ?? 0;
    console.log(`  latência (POST /reservas sob stress): p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${pmax.toFixed(1)}ms n=${tempos.length}`);
    ok(tempos.length > 0, 'medição de latência coletada');

    // =================== invariante final no banco ===================
    console.log('\ninvariante final');

    // varre todas as salas, garante nenhuma sobreposição ativa
    const salasTodas = await (await fetch(base + '/salas')).json();
    let globalOk = true;
    for (const s of salasTodas) {
      const lista = await ativasNaSala(base, s.id);
      if (!noSobreposicao(lista)) globalOk = false;
    }
    ok(globalOk, 'TODAS as salas: nenhuma reserva ativa sobreposta no banco');

    console.log(`\nTOTAL stress: ${total - falhas}/${total} OK, ${falhas} falha(s)`);
    if (falhas > 0) process.exitCode = 1;
  } finally {
    await app.close();
  }
}

main().catch((e) => { console.error('Erro fatal:', e); process.exit(1); });
