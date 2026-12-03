// Testes de sobrevivência da API WorkHub — 4 rodadas independentes.
// Cada rodada sobe um servidor novo com banco em memória, executa a bateria completa
// (funcionalidades, validações, idempotência, cancelamento, relatório e CONCORRÊNCIA) e derruba.
//
// Uso: node tests/survival.mjs   (ou `npm test`)

import { createServer } from '../src/server.js';
import { openDatabase } from '../src/db.js';

const RODADAS = 4;
const dia = (n) => `2027-03-${String(n).padStart(2, '0')}`;
const T = (diaN, hora) => `${dia(diaN)}T${hora}:00Z`;

// ---------- infraestrutura ----------

async function api(base, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* resposta não-JSON */ }
  return { status: res.status, body: json, headers: res.headers };
}

async function subirServidor() {
  const app = createServer({ db: openDatabase(':memory:') });
  const addr = await app.listen(0, '127.0.0.1');
  return { app, base: `http://127.0.0.1:${addr.port}` };
}

// ---------- bateria de testes de uma rodada ----------

async function rodada(numero, base) {
  const falhas = [];
  let total = 0;
  const ok = (cond, nome, detalhes) => {
    total++;
    if (!cond) falhas.push({ nome, detalhes });
  };
  const secao = (nome) => process.stdout.write(`    · ${nome}\n`);

  // ===== cadastros =====
  secao('cadastros');

  let r = await api(base, 'GET', '/saude');
  ok(r.status === 200, 'GET /saude retorna 200', r);

  // unidade
  r = await api(base, 'POST', '/unidades', { nome: `Unidade ${numero}`, endereco: 'Rua X, 1' });
  ok(r.status === 201 && r.body?.id, 'POST /unidades cria unidade (201)', r);
  const unidadeId = r.body?.id;

  r = await api(base, 'POST', '/unidades', { endereco: 'sem nome' });
  ok(r.status === 400 && r.body?.erro?.codigo === 'VALIDACAO', 'POST /unidades sem nome -> 400', r);

  r = await api(base, 'GET', `/unidades/${unidadeId}`);
  ok(r.status === 200 && r.body?.nome === `Unidade ${numero}`, 'GET /unidades/:id', r);

  r = await api(base, 'GET', '/unidades/999999');
  ok(r.status === 404, 'GET /unidades inexistente -> 404', r);

  // segunda unidade + sala de outra unidade
  r = await api(base, 'POST', '/unidades', { nome: `Unidade ${numero} B` });
  const outraUnidadeId = r.body?.id;

  // sala
  r = await api(base, 'POST', '/salas', { unidadeId, nome: 'Sala Azul', capacidade: 4 });
  ok(r.status === 201 && r.body?.id && r.body?.situacao === 'DISPONIVEL' && r.body?.capacidade === 4, 'POST /salas cria sala DISPONIVEL', r);
  const salaId = r.body?.id;

  r = await api(base, 'POST', '/salas', { unidadeId, nome: 'Sala X', capacidade: 0 });
  ok(r.status === 400, 'sala capacidade 0 -> 400', r);

  r = await api(base, 'POST', '/salas', { unidadeId, nome: 'Sala X', capacidade: 1.5 });
  ok(r.status === 400, 'sala capacidade não inteira -> 400', r);

  r = await api(base, 'POST', '/salas', { unidadeId: 999999, nome: 'Sala X', capacidade: 1 });
  ok(r.status === 400 && r.body?.erro?.codigo === 'UNIDADE_INEXISTENTE', 'sala em unidade inexistente -> 400', r);

  r = await api(base, 'POST', '/salas', { unidadeId, capacidade: 1 });
  ok(r.status === 400, 'sala sem nome -> 400', r);

  r = await api(base, 'POST', '/salas', { unidadeId: outraUnidadeId, nome: 'Sala Verde', capacidade: 10 });
  const salaOutraUnidadeId = r.body?.id;

  r = await api(base, 'GET', `/salas/${salaId}`);
  ok(r.status === 200 && r.body?.nome === 'Sala Azul', 'GET /salas/:id', r);

  r = await api(base, 'GET', `/unidades/${unidadeId}/salas`);
  ok(r.status === 200 && r.body?.some((s) => s.id === salaId), 'GET /unidades/:id/salas', r);

  // cliente
  r = await api(base, 'POST', '/clientes', { nome: 'Cliente A', email: `a${numero}@workhub.test` });
  ok(r.status === 201 && r.body?.id, 'POST /clientes cria cliente', r);
  const clienteA = r.body?.id;

  r = await api(base, 'POST', '/clientes', { nome: 'Cliente B' });
  const clienteB = r.body?.id;

  r = await api(base, 'POST', '/clientes', { email: 'x@y.z' });
  ok(r.status === 400, 'cliente sem nome -> 400', r);

  r = await api(base, 'POST', '/clientes', { nome: 'Dup', email: `a${numero}@workhub.test` });
  ok(r.status === 409 && r.body?.erro?.codigo === 'EMAIL_DUPLICADO', 'e-mail duplicado -> 409', r);

  r = await api(base, 'GET', `/clientes/${clienteA}`);
  ok(r.status === 200 && r.body?.nome === 'Cliente A', 'GET /clientes/:id', r);

  r = await api(base, 'GET', '/clientes/999999');
  ok(r.status === 404, 'GET /clientes inexistente -> 404', r);

  // ===== validações de reserva =====
  secao('validações de reserva');

  const baseReserva = { clienteId: clienteA, salaId, inicio: T(5, '09:00'), fim: T(5, '10:00'), participantes: 2 };

  r = await api(base, 'POST', '/reservas', { ...baseReserva, clienteId: 999999 });
  ok(r.status === 400 && r.body?.erro?.codigo === 'CLIENTE_INEXISTENTE', 'cliente inexistente -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, salaId: 999999 });
  ok(r.status === 400 && r.body?.erro?.codigo === 'SALA_INEXISTENTE', 'sala inexistente -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: 'não-é-data' });
  ok(r.status === 400, 'inicio inválido -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(5, '10:00'), fim: T(5, '10:00') });
  ok(r.status === 400, 'fim == inicio -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(5, '11:00'), fim: T(5, '10:00') });
  ok(r.status === 400, 'fim < inicio -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, participantes: 0 });
  ok(r.status === 400, 'participantes 0 -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, participantes: 5 });
  ok(r.status === 409 && r.body?.erro?.codigo === 'CAPACIDADE_EXCEDIDA', 'participantes > capacidade -> 409', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, participantes: 4 });
  // ainda não há conflito nesta janela; participantes == capacidade é permitido
  ok(r.status === 201, 'participantes == capacidade permitido', r);
  const reservaCap = r.body?.id;
  if (reservaCap) await api(base, 'POST', `/reservas/${reservaCap}/cancelar`);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, participantes: 2.5 });
  ok(r.status === 400, 'participantes não inteiro -> 400', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, participantes: undefined });
  ok(r.status === 400, 'participantes ausente -> 400', r);

  // ISO com fuso horário é normalizado para UTC
  r = await api(base, 'POST', '/reservas', {
    ...baseReserva, inicio: `${dia(6)}T06:00:00-03:00`, fim: `${dia(6)}T07:00:00-03:00`,
  });
  ok(r.status === 201 && Date.parse(r.body?.inicio) === Date.parse(T(6, '09:00')) && Date.parse(r.body?.fim) === Date.parse(T(6, '10:00')), 'ISO com fuso normalizado para UTC', r);
  const reservaFuso = r.body?.id;
  if (reservaFuso) await api(base, 'POST', `/reservas/${reservaFuso}/cancelar`);

  // ===== sala indisponível =====
  secao('situação da sala');

  r = await api(base, 'PUT', `/salas/${salaId}/situacao`, { situacao: 'INDISPONIVEL' });
  ok(r.status === 200 && r.body?.situacao === 'INDISPONIVEL', 'PUT /salas/:id/situacao INDISPONIVEL', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(7, '09:00'), fim: T(7, '10:00') });
  ok(r.status === 409 && r.body?.erro?.codigo === 'SALA_INDISPONIVEL', 'sala indisponível -> 409', r);

  r = await api(base, 'PUT', `/salas/${salaId}/situacao`, { situacao: 'DISPONIVEL' });
  ok(r.status === 200 && r.body?.situacao === 'DISPONIVEL', 'sala volta a DISPONIVEL', r);

  // ===== reserva básica =====
  secao('reserva básica + consulta');

  r = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(8, '09:00'), fim: T(8, '10:00') });
  ok(r.status === 201 && r.body?.situacao === 'AGENDADA' && r.body?.id, 'cria reserva AGENDADA', r);
  const reserva1 = r.body?.id;

  r = await api(base, 'GET', `/reservas/${reserva1}`);
  ok(r.status === 200 && r.body?.id === reserva1 && r.body?.salaId === salaId && r.body?.clienteId === clienteA, 'GET /reservas/:id', r);

  r = await api(base, 'GET', '/reservas/999999');
  ok(r.status === 404, 'GET /reservas inexistente -> 404', r);

  // ===== conflito de horário =====
  secao('conflito de horário');

  const janela = { inicio: T(9, '10:00'), fim: T(9, '12:00') };
  r = await api(base, 'POST', '/reservas', { ...baseReserva, ...janela });
  const reservaConf = r.body?.id;
  ok(r.status === 201, 'reserva base para teste de conflito', r);

  const conflitantes = [
    ['idêntica', { inicio: T(9, '10:00'), fim: T(9, '12:00') }],
    ['sobreposição no início', { inicio: T(9, '09:00'), fim: T(9, '11:00') }],
    ['sobreposição no fim', { inicio: T(9, '11:00'), fim: T(9, '13:00') }],
    ['contida dentro', { inicio: T(9, '10:30'), fim: T(9, '11:30') }],
    ['contém a existente', { inicio: T(9, '09:00'), fim: T(9, '13:00') }],
  ];
  for (const [nome, j] of conflitantes) {
    const rr = await api(base, 'POST', '/reservas', { ...baseReserva, clienteId: clienteB, ...j });
    ok(rr.status === 409 && rr.body?.erro?.codigo === 'CONFLITO_HORARIO', `conflito (${nome}) -> 409`, rr);
  }

  // contíguos são permitidos
  let rAntes = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(9, '08:00'), fim: T(9, '10:00') });
  ok(rAntes.status === 201, 'encontro contíguo antes (fim==inicio) permitido', rAntes);
  let rDepois = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(9, '12:00'), fim: T(9, '13:00') });
  ok(rDepois.status === 201, 'encontro contíguo depois (inicio==fim) permitido', rDepois);

  // outra sala no mesmo horário não conflita
  r = await api(base, 'POST', '/reservas', { ...baseReserva, salaId: salaOutraUnidadeId, inicio: T(9, '10:00'), fim: T(9, '12:00') });
  ok(r.status === 201, 'mesmo horário em outra sala permitido', r);

  // ===== cancelamento =====
  secao('cancelamento');

  r = await api(base, 'POST', `/reservas/${reservaConf}/cancelar`);
  ok(r.status === 200 && r.body?.situacao === 'CANCELADA', 'cancelar reserva -> CANCELADA', r);

  r = await api(base, 'POST', `/reservas/${reservaConf}/cancelar`);
  ok(r.status === 200 && r.body?.situacao === 'CANCELADA', 'cancelar já cancelada (idempotente)', r);

  r = await api(base, 'POST', '/reservas/999999/cancelar');
  ok(r.status === 404, 'cancelar inexistente -> 404', r);

  // reserva cancelada não bloqueia novo agendamento no mesmo período
  r = await api(base, 'POST', '/reservas', { ...baseReserva, clienteId: clienteB, ...janela });
  ok(r.status === 201, 'cancelada não impede novo agendamento no mesmo período', r);
  const reReserva = r.body?.id;

  // contíguos que restaram ainda ocupam os cantos; verificar sobreposição central livre após cancelar a nova
  if (reReserva) await api(base, 'POST', `/reservas/${reReserva}/cancelar`);

  // ===== realizada =====
  secao('estado REALIZADA');

  r = await api(base, 'POST', `/reservas/${reserva1}/realizar`);
  ok(r.status === 200 && r.body?.situacao === 'REALIZADA', 'marcar REALIZADA', r);

  r = await api(base, 'POST', `/reservas/${reserva1}/cancelar`);
  ok(r.status === 409, 'cancelar reserva REALIZADA -> 409', r);

  // ===== idempotência =====
  secao('idempotência (mesma requisição não duplica)');

  const idemPayload = { ...baseReserva, inicio: T(11, '09:00'), fim: T(11, '10:00') };

  r = await api(base, 'POST', '/reservas', idemPayload, { 'Idempotency-Key': `k-${numero}-seq` });
  const idSeq1 = r.body?.id;
  ok(r.status === 201, '1ª com Idempotency-Key -> 201', r);

  r = await api(base, 'POST', '/reservas', idemPayload, { 'Idempotency-Key': `k-${numero}-seq` });
  ok(r.status === 200 && r.body?.id === idSeq1 && r.headers.get('idempotency-replayed') === 'true', 'repetição com mesma chave -> mesma reserva', r);

  // contagem não aumentou
  let lista = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(11, '00:00')}&ate=${T(11, '23:59')}`);
  ok(lista.body?.length === 1, 'repetição não criou segunda reserva', lista);

  // mesma chave em paralelo
  const par1 = api(base, 'POST', '/reservas', { ...idemPayload, inicio: T(12, '09:00'), fim: T(12, '10:00') }, { 'Idempotency-Key': `k-${numero}-par` });
  const par2 = api(base, 'POST', '/reservas', { ...idemPayload, inicio: T(12, '09:00'), fim: T(12, '10:00') }, { 'Idempotency-Key': `k-${numero}-par` });
  const [pr1, pr2] = await Promise.all([par1, par2]);
  const sucessoPar = [pr1, pr2].filter((x) => x.status === 201 || x.status === 200);
  ok(sucessoPar.length === 2 && pr1.body?.id === pr2.body?.id, 'mesma chave em paralelo -> mesma reserva', { pr1, pr2 });

  lista = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(12, '00:00')}&ate=${T(12, '23:59')}`);
  ok(lista.body?.length === 1, 'chave paralela não duplicou', lista);

  // mesma requisição idêntica SEM chave, em paralelo: no máximo uma confirmada
  const N = 8;
  const dup = Array.from({ length: N }, () =>
    api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(13, '09:00'), fim: T(13, '10:00') }));
  const dupRes = await Promise.all(dup);
  const criadas = dupRes.filter((x) => x.status === 201).length;
  const conflitos = dupRes.filter((x) => x.status === 409).length;
  ok(criadas === 1 && conflitos === N - 1, `idêntica sem chave em paralelo: 1 criada, ${N - 1} conflito`, dupRes.map((x) => x.status));
  lista = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(13, '00:00')}&ate=${T(13, '23:59')}`);
  ok(lista.body?.length === 1, 'apenas uma reserva persistida', lista);

  // ===== CONCORRÊNCIA DE VERDADE =====
  secao('concorrência (N simultâneas na mesma sala)');

  // 8.1 — janelas idênticas, clientes distintos, sem chave de idempotência
  const M = 10;
  const conc = Array.from({ length: M }, (_, i) =>
    api(base, 'POST', '/reservas', { clienteId: i % 2 ? clienteA : clienteB, salaId, inicio: T(15, '09:00'), fim: T(15, '10:00'), participantes: 1 }));
  const concRes = await Promise.all(conc);
  const confirmadas = concRes.filter((x) => x.status === 201).length;
  ok(confirmadas === 1, `concorrência idêntica: exatamente 1 confirmada de ${M}`, concRes.map((x) => x.status));

  lista = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(15, '00:00')}&ate=${T(15, '23:59')}`);
  ok(lista.body?.length === 1, 'banco consistente após concorrência idêntica', lista);

  // 8.2 — janelas sobrepostas (deslocadas), verifica que confirmadas não se sobrepõem
  const janelas = [
    ['09:00', '11:00'], ['09:30', '10:30'], ['10:00', '12:00'], ['09:15', '09:45'],
    ['11:00', '12:00'], ['08:00', '13:00'], ['09:45', '10:15'], ['12:00', '13:00'],
  ];
  const conc2 = janelas.map(([a, b]) =>
    api(base, 'POST', '/reservas', { clienteId: clienteA, salaId, inicio: T(16, a), fim: T(16, b), participantes: 1 }));
  const conc2Res = await Promise.all(conc2);
  const confirmadas2 = conc2Res.filter((x) => x.status === 201).map((x) => x.body);

  let sobreposicao = false;
  for (let i = 0; i < confirmadas2.length; i++) {
    for (let j = i + 1; j < confirmadas2.length; j++) {
      const a = confirmadas2[i], b = confirmadas2[j];
      if (a.inicio < b.fim && a.fim > b.inicio) sobreposicao = true;
    }
  }
  ok(!sobreposicao, 'nenhum par de reservas confirmadas sobrepostas', confirmadas2);

  // verifica contra o banco também
  lista = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(16, '00:00')}&ate=${T(16, '23:59')}&situacao=AGENDADA`);
  const ativas = lista.body ?? [];
  let sobreposicaoDb = false;
  for (let i = 0; i < ativas.length; i++) {
    for (let j = i + 1; j < ativas.length; j++) {
      if (ativas[i].inicio < ativas[j].fim && ativas[i].fim > ativas[j].inicio) sobreposicaoDb = true;
    }
  }
  ok(!sobreposicaoDb && ativas.length === confirmadas2.length, 'banco sem sobreposições após stress', { db: ativas.length, conf: confirmadas2.length });

  // ===== listagens =====
  secao('listagens');

  // clienteA tem reservas; listar todas
  let rl = await api(base, 'GET', `/clientes/${clienteA}/reservas`);
  ok(rl.status === 200 && Array.isArray(rl.body) && rl.body.length >= 1, 'GET /clientes/:id/reservas', rl);
  ok(rl.body.every((x) => x.clienteId === clienteA), 'lista só reservas do cliente', rl);

  // filtro por situação
  rl = await api(base, 'GET', `/clientes/${clienteA}/reservas?situacao=CANCELADA`);
  ok(rl.status === 200 && rl.body.every((x) => x.situacao === 'CANCELADA'), 'filtro situacao=CANCELADA', rl);

  // filtro por período
  rl = await api(base, 'GET', `/clientes/${clienteA}/reservas?de=${T(1, '00:00')}&ate=${T(2, '00:00')}`);
  ok(rl.status === 200 && rl.body.length === 0, 'cliente sem reservas no período', rl);

  rl = await api(base, 'GET', `/clientes/999999/reservas`);
  ok(rl.status === 404, 'reservas de cliente inexistente -> 404', rl);

  // sala em período
  rl = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(9, '00:00')}&ate=${T(9, '23:59')}`);
  ok(rl.status === 200 && rl.body.length >= 1, 'GET /salas/:id/reservas no período', rl);
  ok(rl.body.every((x) => x.salaId === salaId && x.inicio < T(9, '23:59') && x.fim > T(9, '00:00')), 'lista só sobreposições no período', rl);

  rl = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(1, '00:00')}&ate=${T(1, '23:59')}`);
  ok(rl.status === 200 && rl.body.length === 0, 'sala sem reservas no período', rl);

  rl = await api(base, 'GET', `/salas/${salaId}/reservas`);
  ok(rl.status === 400, 'sala/reservas sem período -> 400', rl);

  rl = await api(base, 'GET', `/salas/${salaId}/reservas?de=${T(9, '10:00')}&ate=${T(9, '09:00')}`);
  ok(rl.status === 400, 'período invertido -> 400', rl);

  // ===== salas disponíveis =====
  secao('salas disponíveis');

  // salaId ocupada em 16/03 09-13 parcial... use dia 15: salaId ocupada 09-10 em dia 15
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(15, '09:00')}&ate=${T(15, '10:00')}`);
  ok(r.status === 200 && !r.body.some((s) => s.id === salaId), 'sala ocupada não aparece como disponível', r);
  ok(r.body.some((s) => s.id === salaOutraUnidadeId), 'sala livre aparece como disponível', r);

  // janela livre em salaId
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(15, '14:00')}&ate=${T(15, '15:00')}`);
  ok(r.body.some((s) => s.id === salaId), 'sala disponível em horário livre', r);

  // contíguo ao fim da reserva: 10:00-11:00 em dia 15 (reserva 09-10)
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(15, '10:00')}&ate=${T(15, '11:00')}`);
  ok(r.body.some((s) => s.id === salaId), 'contíguo não bloqueia disponibilidade', r);

  // capacidade mínima
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(20, '09:00')}&ate=${T(20, '10:00')}&capacidadeMinima=5`);
  ok(r.status === 200 && !r.body.some((s) => s.id === salaId) && r.body.some((s) => s.id === salaOutraUnidadeId), 'filtro capacidadeMinima', r);

  // unidade
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(20, '09:00')}&ate=${T(20, '10:00')}&unidadeId=${unidadeId}`);
  ok(r.body.every((s) => s.unidadeId === unidadeId) && r.body.some((s) => s.id === salaId), 'filtro unidadeId', r);

  // sala indisponível não aparece
  await api(base, 'PUT', `/salas/${salaId}/situacao`, { situacao: 'INDISPONIVEL' });
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(21, '09:00')}&ate=${T(21, '10:00')}`);
  ok(!r.body.some((s) => s.id === salaId), 'sala INDISPONIVEL não aparece', r);
  await api(base, 'PUT', `/salas/${salaId}/situacao`, { situacao: 'DISPONIVEL' });

  // cancelada libera disponibilidade
  const rTmp = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(22, '09:00'), fim: T(22, '10:00') });
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(22, '09:00')}&ate=${T(22, '10:00')}`);
  ok(!r.body.some((s) => s.id === salaId), 'reserva ativa bloqueia disponibilidade', r);
  await api(base, 'POST', `/reservas/${rTmp.body?.id}/cancelar`);
  r = await api(base, 'GET', `/salas/disponiveis?de=${T(22, '09:00')}&ate=${T(22, '10:00')}`);
  ok(r.body.some((s) => s.id === salaId), 'cancelada libera disponibilidade', r);

  r = await api(base, 'GET', `/salas/disponiveis?de=${T(20, '09:00')}`);
  ok(r.status === 400, 'disponiveis sem "ate" -> 400', r);

  // ===== relatório por sala =====
  secao('relatório reservas por sala');

  // prepara cenário determinístico numa sala nova
  const salaRel = await api(base, 'POST', '/salas', { unidadeId, nome: 'Sala Relatório', capacidade: 3 });
  const salaRelId = salaRel.body?.id;

  await api(base, 'POST', '/reservas', { clienteId: clienteA, salaId: salaRelId, inicio: T(24, '09:00'), fim: T(24, '10:00'), participantes: 1 });
  const rr2 = await api(base, 'POST', '/reservas', { clienteId: clienteA, salaId: salaRelId, inicio: T(24, '11:00'), fim: T(24, '12:00'), participantes: 1 });
  await api(base, 'POST', `/reservas/${rr2.body?.id}/realizar`);
  const rr3 = await api(base, 'POST', '/reservas', { clienteId: clienteA, salaId: salaRelId, inicio: T(24, '13:00'), fim: T(24, '14:00'), participantes: 1 });
  await api(base, 'POST', `/reservas/${rr3.body?.id}/cancelar`);
  // reserva fora do período
  await api(base, 'POST', '/reservas', { clienteId: clienteA, salaId: salaRelId, inicio: T(26, '09:00'), fim: T(26, '10:00'), participantes: 1 });

  r = await api(base, 'GET', `/relatorios/salas/reservas?de=${T(24, '00:00')}&ate=${T(25, '00:00')}`);
  ok(r.status === 200 && Array.isArray(r.body?.salas), 'GET /relatorios/salas/reservas', r);
  const linha = r.body?.salas?.find((s) => s.salaId === salaRelId);
  ok(linha, 'sala aparece no relatório', r);
  ok(linha?.quantidadeReservas === 2, 'total não canceladas no período == 2', linha);
  ok(linha?.quantidadeRealizadas === 1, 'realizadas == 1', linha);
  ok(linha?.porSituacao?.AGENDADA === 1 && linha?.porSituacao?.REALIZADA === 1 && linha?.porSituacao?.CANCELADA === 1, 'breakdown porSituacao', linha);

  // salas sem reservas aparecem com zero
  ok(r.body.salas.some((s) => s.quantidadeReservas === 0), 'salas com zero reservas incluídas', r.body.salas);

  // totais
  ok(typeof r.body.totais?.quantidadeReservas === 'number', 'totais gerais', r.body.totais);

  // reserva fora do período não conta
  const linhaDia26 = r.body.salas.find((s) => s.salaId === salaRelId);
  ok(linhaDia26?.quantidadeReservas === 2, 'reserva fora do período não conta', linhaDia26);

  r = await api(base, 'GET', `/relatorios/salas/reservas?de=${T(26, '00:00')}&ate=${T(27, '00:00')}`);
  const linha26 = r.body?.salas?.find((s) => s.salaId === salaRelId);
  ok(linha26?.quantidadeReservas === 1, 'contagem muda com janela', linha26);

  r = await api(base, 'GET', `/relatorios/salas/reservas?de=${T(24, '00:00')}&ate=${T(25, '00:00')}&unidadeId=${unidadeId}`);
  ok(r.body.salas.every((s) => s.unidadeId === unidadeId), 'filtro unidadeId no relatório', r);

  r = await api(base, 'GET', `/relatorios/salas/reservas`);
  ok(r.status === 400, 'relatório sem período -> 400', r);

  // ===== robustez =====
  secao('robustez');

  r = await api(base, 'GET', '/rota-que-nao-existe');
  ok(r.status === 404 && r.body?.erro?.codigo === 'ROTA_NAO_ENCONTRADA', 'rota inexistente -> 404', r);

  r = await api(base, 'DELETE', '/unidades', undefined);
  ok(r.status === 405, 'método não permitido -> 405', r);

  r = await api(base, 'POST', '/reservas', { ...baseReserva, inicio: T(28, '09:00'), fim: T(28, '10:00') }, { 'content-type': 'application/json' });
  ok(r.status === 201, 'POST válido após erros anteriores continua funcionando', r);

  // JSON inválido
  const rawRes = await fetch(base + '/unidades', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nao json' });
  ok(rawRes.status === 400, 'JSON inválido -> 400', rawRes.status);

  // id inválido
  r = await api(base, 'GET', '/reservas/abc');
  ok(r.status === 400, 'id não numérico -> 400', r);

  return { total, falhas };
}

// ---------- 4 rodadas ----------

async function main() {
  console.log(`\nWorkHub API — testes de sobrevivência (${RODADAS} rodadas)\n`);
  let grandTotal = 0;
  let grandFalhas = 0;
  const resumo = [];

  for (let n = 1; n <= RODADAS; n++) {
    console.log(`  Rodada ${n}/${RODADAS}`);
    const { app, base } = await subirServidor();
    let resultado;
    try {
      resultado = await rodada(n, base);
    } catch (e) {
      resultado = { total: 1, falhas: [{ nome: 'exceção inesperada na rodada', detalhes: e instanceof Error ? (e.stack ?? e.message) : e }] };
    } finally {
      await app.close();
    }
    grandTotal += resultado.total;
    grandFalhas += resultado.falhas.length;
    resumo.push({ rodada: n, total: resultado.total, falhas: resultado.falhas.length });
    if (resultado.falhas.length) {
      for (const f of resultado.falhas) {
        console.log(`    ✗ FALHA: ${f.nome}`);
        console.log(`      ${JSON.stringify(f.detalhes)?.slice(0, 600)}`);
      }
    } else {
      console.log(`    ✓ ${resultado.total} verificações OK`);
    }
    console.log('');
  }

  console.log('  Resumo:');
  for (const r of resumo) console.log(`    Rodada ${r.rodada}: ${r.total - r.falhas}/${r.total} OK, ${r.falhas} falha(s)`);
  console.log(`\n  TOTAL: ${grandTotal - grandFalhas}/${grandTotal} OK, ${grandFalhas} falha(s)\n`);

  if (grandFalhas > 0) process.exit(1);
}

main().catch((e) => {
  console.error('Erro fatal nos testes:', e);
  process.exit(1);
});
