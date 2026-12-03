// Definição das rotas da API WorkHub.

import { Router, ApiError, readBody, sendJson } from './http.js';
import {
  textoObrigatorio, textoOpcional, idPositivo, inteiro, situacaoSala,
  instanteISO, periodo, SITUACOES_RESERVA,
} from './validate.js';
import * as dbm from './db.js';
import { identify, requireAdmin, effectiveClienteId } from './auth.js';

export function createRouter(db, { cfg } = {}) {
  const r = new Router();
  const authCfg = cfg ?? { required: false, adminToken: null };
  const authOf = (req) => identify(req, db, authCfg);

  function atorDe(auth) {
    if (!auth) return null;
    if (auth.papel === 'admin') return 'admin';
    return `cliente:${auth.clienteId}`;
  }

  function requireAuth(auth) {
    if (authCfg.required && !auth) throw new ApiError(401, 'NAO_AUTENTICADO', 'Requer autenticação (Bearer).');
  }

  // --- saúde ---------------------------------------------------------------
  r.get('/saude', (req, res) => sendJson(res, 200, { status: 'ok', servico: 'workhub-api' }));
  r.get('/openapi.json', (req, res) => sendJson(res, 200, OPENAPI));

  // --- unidades (admin) ----------------------------------------------------
  r.post('/unidades', async (req, res) => {
    requireAdmin(authOf(req), authCfg);
    const body = await readBody(req);
    const unidade = dbm.criarUnidade(db, {
      nome: textoObrigatorio(body.nome, 'nome', { max: 200 }),
      endereco: textoOpcional(body.endereco, 'endereco', { max: 500 }),
    });
    sendJson(res, 201, unidade);
  });

  r.get('/unidades', (req, res) => sendJson(res, 200, dbm.listarUnidades(db)));

  r.get('/unidades/:id', (req, res, { params }) => {
    const unidade = dbm.buscarUnidade(db, idPositivo(params.id, 'id'));
    if (!unidade) throw new ApiError(404, 'UNIDADE_INEXISTENTE', `Unidade ${params.id} não existe.`);
    sendJson(res, 200, unidade);
  });

  r.get('/unidades/:id/salas', (req, res, { params }) => {
    const id = idPositivo(params.id, 'id');
    if (!dbm.buscarUnidade(db, id)) throw new ApiError(404, 'UNIDADE_INEXISTENTE', `Unidade ${id} não existe.`);
    sendJson(res, 200, dbm.listarSalas(db, { unidadeId: id }));
  });

  // --- salas (cadastro/edição = admin) -------------------------------------
  r.post('/salas', async (req, res) => {
    requireAdmin(authOf(req), authCfg);
    const body = await readBody(req);
    const sala = dbm.criarSala(db, {
      unidadeId: idPositivo(body.unidadeId, 'unidadeId'),
      nome: textoObrigatorio(body.nome, 'nome', { max: 200 }),
      capacidade: inteiro(body.capacidade, 'capacidade', { min: 1, max: 1_000_000 }),
      situacao: situacaoSala(body.situacao),
    });
    sendJson(res, 201, sala);
  });

  r.get('/salas', (req, res, { query }) => {
    const unidadeId = query.get('unidadeId');
    sendJson(res, 200, dbm.listarSalas(db, { unidadeId: unidadeId ? idPositivo(unidadeId, 'unidadeId') : null }));
  });

  r.get('/salas/disponiveis', (req, res, { query }) => {
    const { de, ate } = periodo(query.get('de'), query.get('ate'));
    const capacidadeMinimaRaw = query.get('capacidadeMinima') ?? query.get('capacidade') ?? null;
    const capacidadeMinima = capacidadeMinimaRaw === null ? 1 : idPositivo(capacidadeMinimaRaw, 'capacidadeMinima');
    const unidadeIdRaw = query.get('unidadeId');
    const unidadeId = unidadeIdRaw === null ? null : idPositivo(unidadeIdRaw, 'unidadeId');
    sendJson(res, 200, dbm.salasDisponiveis(db, { de, ate, capacidadeMinima, unidadeId }));
  });

  r.get('/salas/:id', (req, res, { params }) => {
    const sala = dbm.buscarSala(db, idPositivo(params.id, 'id'));
    if (!sala) throw new ApiError(404, 'SALA_INEXISTENTE', `Sala ${params.id} não existe.`);
    sendJson(res, 200, sala);
  });

  r.put('/salas/:id', async (req, res, { params }) => {
    requireAdmin(authOf(req), authCfg);
    const body = await readBody(req);
    const id = idPositivo(params.id, 'id');
    const patch = {};
    if (body.nome !== undefined) patch.nome = textoObrigatorio(body.nome, 'nome', { max: 200 });
    if (body.capacidade !== undefined) patch.capacidade = inteiro(body.capacidade, 'capacidade', { min: 1, max: 1_000_000 });
    if (body.situacao !== undefined) patch.situacao = situacaoSala(body.situacao);
    sendJson(res, 200, dbm.atualizarSala(db, id, patch));
  });

  r.put('/salas/:id/situacao', async (req, res, { params }) => {
    requireAdmin(authOf(req), authCfg);
    const body = await readBody(req);
    const id = idPositivo(params.id, 'id');
    sendJson(res, 200, dbm.atualizarSala(db, id, { situacao: situacaoSala(body.situacao) }));
  });

  // --- clientes ------------------------------------------------------------
  r.post('/clientes', async (req, res) => {
    // Cadastro é público; com auth ativa, exige admin.
    if (authCfg.required) requireAdmin(authOf(req), authCfg);
    const body = await readBody(req);
    const cliente = dbm.criarCliente(db, {
      nome: textoObrigatorio(body.nome, 'nome', { max: 200 }),
      email: textoOpcional(body.email, 'email', { max: 320 }),
      telefone: textoOpcional(body.telefone, 'telefone', { max: 50 }),
      documento: textoOpcional(body.documento, 'documento', { max: 100 }),
    });
    sendJson(res, 201, cliente); // `token` aparece SÓ nesta resposta de criação
  });

  r.get('/clientes/:id', (req, res, { params }) => {
    const auth = authOf(req);
    requireAuth(auth);
    const id = idPositivo(params.id, 'id');
    if (authCfg.required && auth.papel === 'cliente' && auth.clienteId !== id) {
      throw new ApiError(403, 'PROIBIDO', 'Você só pode acessar seus próprios dados.');
    }
    const cliente = dbm.buscarCliente(db, id);
    if (!cliente) throw new ApiError(404, 'CLIENTE_INEXISTENTE', `Cliente ${params.id} não existe.`);
    sendJson(res, 200, cliente); // sem `token`
  });

  // --- reservas ------------------------------------------------------------
  r.post('/reservas', async (req, res) => {
    const auth = authOf(req);
    requireAuth(auth);
    const body = await readBody(req);

    const clienteId = effectiveClienteId(auth, authCfg, idPositivo(body.clienteId, 'clienteId'), { forCreate: true });
    const salaId = idPositivo(body.salaId, 'salaId');
    const inicio = instanteISO(body.inicio, 'inicio');
    const fim = instanteISO(body.fim, 'fim');
    if (Date.parse(fim) <= Date.parse(inicio)) {
      throw new ApiError(400, 'VALIDACAO', 'O horário final deve ser posterior ao horário inicial.', { inicio, fim });
    }
    const participantes = inteiro(body.participantes, 'participantes', { min: 1, max: 1_000_000 });

    const headerKey = req.headers['idempotency-key'];
    let chaveIdempotencia = null;
    if (typeof headerKey === 'string' && headerKey.trim() !== '') chaveIdempotencia = headerKey.trim();
    else if (typeof body.chaveIdempotencia === 'string' && body.chaveIdempotencia.trim() !== '') chaveIdempotencia = body.chaveIdempotencia.trim();
    if (chaveIdempotencia && chaveIdempotencia.length > 255) {
      throw new ApiError(400, 'VALIDACAO', 'Idempotency-Key deve ter no máximo 255 caracteres.');
    }

    const { reserva, replayed } = dbm.criarReserva(db, {
      clienteId, salaId, inicio, fim, participantes, chaveIdempotencia, ator: atorDe(auth),
    });
    sendJson(res, replayed ? 200 : 201, reserva, replayed ? { 'Idempotency-Replayed': 'true' } : {});
  });

  r.get('/reservas/:id', (req, res, { params }) => {
    const auth = authOf(req);
    requireAuth(auth);
    const id = idPositivo(params.id, 'id');
    const reserva = dbm.buscarReserva(db, id);
    if (!reserva) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${params.id} não existe.`);
    assertOwnOrAdmin(auth, authCfg, reserva);
    sendJson(res, 200, reserva);
  });

  r.post('/reservas/:id/cancelar', (req, res, { params }) => {
    const auth = authOf(req);
    requireAuth(auth);
    const id = idPositivo(params.id, 'id');
    const atual = dbm.buscarReserva(db, id);
    if (!atual) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${id} não existe.`);
    assertOwnOrAdmin(auth, authCfg, atual);
    const { reserva } = dbm.cancelarReserva(db, id, atorDe(auth));
    sendJson(res, 200, reserva);
  });

  r.post('/reservas/:id/realizar', (req, res, { params }) => {
    const auth = authOf(req);
    // marcar como REALIZADA é operação administrativa
    if (authCfg.required) requireAdmin(auth, authCfg); else requireAuth(auth);
    const { reserva } = dbm.realizarReserva(db, idPositivo(params.id, 'id'), atorDe(auth));
    sendJson(res, 200, reserva);
  });

  r.get('/reservas/:id/eventos', (req, res, { params }) => {
    const auth = authOf(req);
    requireAuth(auth);
    const id = idPositivo(params.id, 'id');
    const reserva = dbm.buscarReserva(db, id);
    if (!reserva) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${id} não existe.`);
    assertOwnOrAdmin(auth, authCfg, reserva);
    sendJson(res, 200, dbm.eventosDaReserva(db, id));
  });

  // --- listagens -----------------------------------------------------------
  r.get('/clientes/:id/reservas', (req, res, { params, query }) => {
    const auth = authOf(req);
    requireAuth(auth);
    const id = idPositivo(params.id, 'id');
    if (authCfg.required && auth.papel === 'cliente' && auth.clienteId !== id) {
      throw new ApiError(403, 'PROIBIDO', 'Você só pode listar suas próprias reservas.');
    }
    if (!dbm.buscarCliente(db, id)) throw new ApiError(404, 'CLIENTE_INEXISTENTE', `Cliente ${id} não existe.`);
    const de = query.get('de');
    const ate = query.get('ate');
    let janela = null;
    if (de !== null || ate !== null) {
      if (de === null || ate === null) throw new ApiError(400, 'VALIDACAO', 'Informe ambos "de" e "ate" para filtrar por período.');
      janela = periodo(de, ate);
    }
    const situacao = parseSituacao(query.get('situacao'));
    sendJson(res, 200, dbm.reservasDoCliente(db, id, { de: janela?.de ?? null, ate: janela?.ate ?? null, situacao }));
  });

  r.get('/salas/:id/reservas', (req, res, { params, query }) => {
    const auth = authOf(req);
    requireAuth(auth);
    const id = idPositivo(params.id, 'id');
    if (!dbm.buscarSala(db, id)) throw new ApiError(404, 'SALA_INEXISTENTE', `Sala ${id} não existe.`);
    const { de, ate } = periodo(query.get('de'), query.get('ate'));
    sendJson(res, 200, dbm.reservasDaSala(db, id, { de, ate, situacao: parseSituacao(query.get('situacao')) }));
  });

  // --- relatório -----------------------------------------------------------
  const relatorio = (req, res, { query }) => {
    const auth = authOf(req);
    if (authCfg.required) requireAdmin(auth, authCfg); // relatório global = admin
    const { de, ate } = periodo(query.get('de'), query.get('ate'));
    const unidadeIdRaw = query.get('unidadeId');
    const unidadeId = unidadeIdRaw === null ? null : idPositivo(unidadeIdRaw, 'unidadeId');
    const { salas, totais } = dbm.relatorioReservasPorSala(db, { de, ate, unidadeId });
    sendJson(res, 200, {
      periodo: { de, ate },
      criterio: 'reserva conta no período se sobrepõe a [de, ate); total exclui CANCELADA; sobreposição com intervalo da reserva',
      salas,
      totais,
    });
  };
  r.get('/relatorios/salas/reservas', relatorio);
  r.get('/relatorios/reservas-por-sala', relatorio);

  return r;
}

function assertOwnOrAdmin(auth, authCfg, reserva) {
  if (!authCfg.required) return;
  if (!auth) throw new ApiError(401, 'NAO_AUTENTICADO', 'Requer autenticação (Bearer).');
  if (auth.papel === 'admin') return;
  if (auth.clienteId !== reserva.clienteId) throw new ApiError(403, 'PROIBIDO', 'Você só pode acessar suas próprias reservas.');
}

function parseSituacao(raw) {
  if (raw === null) return null;
  const s = raw.toUpperCase();
  if (!SITUACOES_RESERVA.includes(s)) throw new ApiError(400, 'VALIDACAO', `situacao inválida. Use: ${SITUACOES_RESERVA.join(', ')}.`);
  return s;
}

// OpenAPI mínimo (contrato máquina-legível). Versão completa em docs/openapi.yaml.
const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'WorkHub API', version: '2.0.0', description: 'Reservas de salas de reunião.' },
  paths: {
    '/unidades': { post: { summary: 'Cadastrar unidade (admin)', responses: { 201: { description: 'ok' } } }, get: { summary: 'Listar unidades', responses: { 200: { description: 'ok' } } } },
    '/salas': { post: { summary: 'Cadastrar sala (admin)', responses: { 201: { description: 'ok' } } }, get: { summary: 'Listar salas', responses: { 200: { description: 'ok' } } } },
    '/salas/disponiveis': { get: { summary: 'Salas disponíveis no intervalo', parameters: [{ name: 'de', in: 'query', required: true }, { name: 'ate', in: 'query', required: true }], responses: { 200: { description: 'ok' } } } },
    '/salas/{id}/reservas': { get: { summary: 'Reservas da sala em período', responses: { 200: { description: 'ok' } } } },
    '/clientes': { post: { summary: 'Cadastrar cliente', responses: { 201: { description: 'ok' } } } },
    '/clientes/{id}/reservas': { get: { summary: 'Reservas do cliente', responses: { 200: { description: 'ok' } } } },
    '/reservas': { post: { summary: 'Criar reserva (idempotente via Idempotency-Key)', responses: { 201: { description: 'criada' }, 409: { description: 'conflito' } } } },
    '/reservas/{id}': { get: { summary: 'Consultar reserva', responses: { 200: { description: 'ok' } } } },
    '/reservas/{id}/cancelar': { post: { summary: 'Cancelar reserva', responses: { 200: { description: 'ok' } } } },
    '/reservas/{id}/realizar': { post: { summary: 'Marcar como realizada (admin)', responses: { 200: { description: 'ok' } } } },
    '/reservas/{id}/eventos': { get: { summary: 'Histórico/auditoria da reserva', responses: { 200: { description: 'ok' } } } },
    '/relatorios/salas/reservas': { get: { summary: 'Reservas por sala no período', responses: { 200: { description: 'ok' } } } },
  },
};
