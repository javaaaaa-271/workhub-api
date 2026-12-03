// Definição das rotas da API WorkHub.

import { Router, ApiError, readBody, sendJson } from './http.js';
import {
  textoObrigatorio, textoOpcional, idPositivo, inteiro, situacaoSala,
  instanteISO, periodo, SITUACOES_RESERVA,
} from './validate.js';
import * as dbm from './db.js';

export function createRouter(db) {
  const r = new Router();

  // --- saúde ---------------------------------------------------------------
  r.get('/saude', (req, res) => {
    sendJson(res, 200, { status: 'ok', servico: 'workhub-api' });
  });

  // --- unidades ------------------------------------------------------------
  r.post('/unidades', async (req, res) => {
    const body = await readBody(req);
    const unidade = dbm.criarUnidade(db, {
      nome: textoObrigatorio(body.nome, 'nome', { max: 200 }),
      endereco: textoOpcional(body.endereco, 'endereco', { max: 500 }),
    });
    sendJson(res, 201, unidade);
  });

  r.get('/unidades', (req, res) => {
    sendJson(res, 200, dbm.listarUnidades(db));
  });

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

  // --- salas ---------------------------------------------------------------
  r.post('/salas', async (req, res) => {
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

  // IMPORTANTE: /salas/disponiveis antes de /salas/:id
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
    const body = await readBody(req);
    const id = idPositivo(params.id, 'id');
    const patch = {};
    if (body.nome !== undefined) patch.nome = textoObrigatorio(body.nome, 'nome', { max: 200 });
    if (body.capacidade !== undefined) patch.capacidade = inteiro(body.capacidade, 'capacidade', { min: 1, max: 1_000_000 });
    if (body.situacao !== undefined) patch.situacao = situacaoSala(body.situacao);
    sendJson(res, 200, dbm.atualizarSala(db, id, patch));
  });

  r.put('/salas/:id/situacao', async (req, res, { params }) => {
    const body = await readBody(req);
    const id = idPositivo(params.id, 'id');
    const situacao = situacaoSala(body.situacao);
    sendJson(res, 200, dbm.atualizarSala(db, id, { situacao }));
  });

  // --- clientes ------------------------------------------------------------
  r.post('/clientes', async (req, res) => {
    const body = await readBody(req);
    const cliente = dbm.criarCliente(db, {
      nome: textoObrigatorio(body.nome, 'nome', { max: 200 }),
      email: textoOpcional(body.email, 'email', { max: 320 }),
      telefone: textoOpcional(body.telefone, 'telefone', { max: 50 }),
      documento: textoOpcional(body.documento, 'documento', { max: 100 }),
    });
    sendJson(res, 201, cliente);
  });

  r.get('/clientes/:id', (req, res, { params }) => {
    const cliente = dbm.buscarCliente(db, idPositivo(params.id, 'id'));
    if (!cliente) throw new ApiError(404, 'CLIENTE_INEXISTENTE', `Cliente ${params.id} não existe.`);
    sendJson(res, 200, cliente);
  });

  // --- reservas ------------------------------------------------------------
  r.post('/reservas', async (req, res) => {
    const body = await readBody(req);

    // Validações de formato antes da transação.
    const clienteId = idPositivo(body.clienteId, 'clienteId');
    const salaId = idPositivo(body.salaId, 'salaId');
    const inicio = instanteISO(body.inicio, 'inicio');
    const fim = instanteISO(body.fim, 'fim');
    if (Date.parse(fim) <= Date.parse(inicio)) {
      throw new ApiError(400, 'VALIDACAO', 'O horário final deve ser posterior ao horário inicial.', { inicio, fim });
    }
    const participantes = inteiro(body.participantes, 'participantes', { min: 1, max: 1_000_000 });

    // Chave de idempotência: header `Idempotency-Key` ou campo `chaveIdempotencia` no corpo.
    const headerKey = req.headers['idempotency-key'];
    let chaveIdempotencia = null;
    if (typeof headerKey === 'string' && headerKey.trim() !== '') chaveIdempotencia = headerKey.trim();
    else if (typeof body.chaveIdempotencia === 'string' && body.chaveIdempotencia.trim() !== '') chaveIdempotencia = body.chaveIdempotencia.trim();
    if (chaveIdempotencia && chaveIdempotencia.length > 255) {
      throw new ApiError(400, 'VALIDACAO', 'Idempotency-Key deve ter no máximo 255 caracteres.');
    }

    const { reserva, replayed } = dbm.criarReserva(db, { clienteId, salaId, inicio, fim, participantes, chaveIdempotencia });
    sendJson(res, replayed ? 200 : 201, reserva, replayed ? { 'Idempotency-Replayed': 'true' } : {});
  });

  r.get('/reservas/:id', (req, res, { params }) => {
    const reserva = dbm.buscarReserva(db, idPositivo(params.id, 'id'));
    if (!reserva) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${params.id} não existe.`);
    sendJson(res, 200, reserva);
  });

  r.post('/reservas/:id/cancelar', (req, res, { params }) => {
    const { reserva } = dbm.cancelarReserva(db, idPositivo(params.id, 'id'));
    sendJson(res, 200, reserva);
  });

  r.post('/reservas/:id/realizar', (req, res, { params }) => {
    const { reserva } = dbm.realizarReserva(db, idPositivo(params.id, 'id'));
    sendJson(res, 200, reserva);
  });

  // --- listagens -----------------------------------------------------------
  r.get('/clientes/:id/reservas', (req, res, { params, query }) => {
    const id = idPositivo(params.id, 'id');
    if (!dbm.buscarCliente(db, id)) throw new ApiError(404, 'CLIENTE_INEXISTENTE', `Cliente ${id} não existe.`);
    const de = query.get('de');
    const ate = query.get('ate');
    let janela = null;
    if (de !== null || ate !== null) {
      if (de === null || ate === null) throw new ApiError(400, 'VALIDACAO', 'Informe ambos "de" e "ate" para filtrar por período.');
      janela = periodo(de, ate);
    }
    const situacao = query.get('situacao');
    if (situacao !== null && !SITUACOES_RESERVA.includes(situacao.toUpperCase())) {
      throw new ApiError(400, 'VALIDACAO', `situacao inválida. Use: ${SITUACOES_RESERVA.join(', ')}.`);
    }
    sendJson(res, 200, dbm.reservasDoCliente(db, id, {
      de: janela?.de ?? null,
      ate: janela?.ate ?? null,
      situacao: situacao ? situacao.toUpperCase() : null,
    }));
  });

  r.get('/salas/:id/reservas', (req, res, { params, query }) => {
    const id = idPositivo(params.id, 'id');
    if (!dbm.buscarSala(db, id)) throw new ApiError(404, 'SALA_INEXISTENTE', `Sala ${id} não existe.`);
    const { de, ate } = periodo(query.get('de'), query.get('ate'));
    const situacao = query.get('situacao');
    if (situacao !== null && !SITUACOES_RESERVA.includes(situacao.toUpperCase())) {
      throw new ApiError(400, 'VALIDACAO', `situacao inválida. Use: ${SITUACOES_RESERVA.join(', ')}.`);
    }
    sendJson(res, 200, dbm.reservasDaSala(db, id, { de, ate, situacao: situacao ? situacao.toUpperCase() : null }));
  });

  // --- relatório -----------------------------------------------------------
  const relatorio = (req, res, { query }) => {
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
