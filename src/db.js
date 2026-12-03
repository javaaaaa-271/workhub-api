// Camada de dados sobre o SQLite nativo do Node (node:sqlite). Sem dependências externas.
//
// Schema v2 + migração idempotente v1 -> v2:
//  - idempotência ESCOPADA POR CLIENTE: UNIQUE(clienteId, chaveIdempotencia) + payloadHash
//  - AUDITORIA: reserva_eventos (CRIADA/CANCELADA/REALIZADA, ator, snapshot)
//  - clientes.token (opcional) para auth; NUNCA retornado em leituras
//  - retry com backoff em SQLITE_BUSY além do busy_timeout
//
// Consistência / concorrência:
//  - journal_mode=WAL, foreign_keys=ON, busy_timeout, BEGIN IMMEDIATE
//  - check+insert na MESMA transação após obter o lock de escrita; SQLite = um escritor por vez

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { ApiError } from './http.js';

// DDL da tabela reservas (schema v2). Sem comentários com crase dentro (é string JS).
const RESERVAS_DDL = `
CREATE TABLE reservas (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  clienteId INTEGER NOT NULL REFERENCES clientes(id) ON DELETE RESTRICT,
  salaId    INTEGER NOT NULL REFERENCES salas(id) ON DELETE RESTRICT,
  inicio    TEXT NOT NULL,
  fim       TEXT NOT NULL,
  participantes INTEGER NOT NULL CHECK (participantes > 0),
  situacao  TEXT NOT NULL DEFAULT 'AGENDADA' CHECK (situacao IN ('AGENDADA','REALIZADA','CANCELADA')),
  chaveIdempotencia TEXT,
  payloadHash TEXT,
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  atualizadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (fim > inicio),
  UNIQUE (clienteId, chaveIdempotencia)
)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS unidades (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  nome      TEXT NOT NULL,
  endereco  TEXT,
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS salas (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  unidadeId INTEGER NOT NULL REFERENCES unidades(id) ON DELETE RESTRICT,
  nome      TEXT NOT NULL,
  capacidade INTEGER NOT NULL CHECK (capacidade > 0),
  situacao  TEXT NOT NULL DEFAULT 'DISPONIVEL' CHECK (situacao IN ('DISPONIVEL','INDISPONIVEL')),
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  atualizadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS clientes (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  nome      TEXT NOT NULL,
  email     TEXT UNIQUE,
  telefone  TEXT,
  documento TEXT,
  token     TEXT UNIQUE,
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

const RESERVA_EVENTOS_DDL = `
CREATE TABLE IF NOT EXISTS reserva_eventos (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  reservaId INTEGER NOT NULL REFERENCES reservas(id) ON DELETE CASCADE,
  tipo      TEXT NOT NULL CHECK (tipo IN ('CRIADA','CANCELADA','REALIZADA')),
  ator      TEXT,
  dados     TEXT,
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
)`;

export function openDatabase(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');   // antes de tudo: espera lock em vez de falhar
  try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* ex.: DB novo sendo criado por outro processo */ }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = NORMAL');

  // schema idempotente; retry se outro processo estiver criando ao mesmo tempo
  let tries = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      db.exec(SCHEMA);
      db.exec(RESERVAS_DDL.replace('CREATE TABLE reservas', 'CREATE TABLE IF NOT EXISTS reservas') + ';');
      break;
    } catch (e) {
      if (isBusy(e) && tries < 8) { tries++; sleepSync(15 * tries); continue; }
      throw e;
    }
  }

  migrateLegacySchema(db); // v1 -> v2 idempotente + eventos

  // índices (após a tabela reservas existir/migrada)
  db.exec('CREATE INDEX IF NOT EXISTS idx_reservas_sala_periodo ON reservas(salaId, inicio, fim);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_reservas_cliente ON reservas(clienteId, inicio);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_reservas_situacao ON reservas(situacao);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_eventos_reserva ON reserva_eventos(reservaId, criadoEm);');
  return db;
}

// Migração idempotente v1 -> v2 (não perde dados).
//  v1 reservas sem payloadHash + chaveIdempotencia UNIQUE global -> rebuild por cliente;
//  v1 clientes sem token -> ADD COLUMN + índice único; payloadHash antigo fica NULL.
export function migrateLegacySchema(db) {
  const colunas = (tabela) => db.prepare(`PRAGMA table_info(${tabela})`).all().map((c) => c.name);

  if (colunas('clientes').length && !colunas('clientes').includes('token')) {
    db.exec('ALTER TABLE clientes ADD COLUMN token TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_clientes_token ON clientes(token)');
  }

  const rc = colunas('reservas');
  if (rc.length && !rc.includes('payloadHash')) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN');
      db.exec(RESERVAS_DDL.replace('CREATE TABLE reservas', 'CREATE TABLE reservas_v2'));
      db.exec(`INSERT INTO reservas_v2
          (id, clienteId, salaId, inicio, fim, participantes, situacao, chaveIdempotencia, payloadHash, criadoEm, atualizadoEm)
        SELECT id, clienteId, salaId, inicio, fim, participantes, situacao, chaveIdempotencia, NULL, criadoEm, atualizadoEm
        FROM reservas;`);
      db.exec('DROP TABLE reservas;');
      db.exec('ALTER TABLE reservas_v2 RENAME TO reservas;');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* noop */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  db.exec(RESERVA_EVENTOS_DDL + ';');
}

// --- helpers --------------------------------------------------------------

function toId(v) { return Number(v); }
function isBusy(e) { return !!e && typeof e.message === 'string' && e.message.includes('SQLITE_BUSY'); }
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* noop */ } }

const RESERVA_SELECT = `
  SELECT r.id, r.clienteId, r.salaId, r.inicio, r.fim, r.participantes, r.situacao,
         r.chaveIdempotencia, r.payloadHash, r.criadoEm, r.atualizadoEm,
         c.nome AS clienteNome,
         s.nome AS salaNome,
         s.unidadeId AS unidadeId,
         u.nome AS unidadeNome,
         s.capacidade AS salaCapacidade
  FROM reservas r
  JOIN clientes c ON c.id = r.clienteId
  JOIN salas s    ON s.id = r.salaId
  JOIN unidades u ON u.id = s.unidadeId
`;

function mapReserva(row) {
  if (!row) return null;
  return {
    id: toId(row.id),
    clienteId: toId(row.clienteId),
    salaId: toId(row.salaId),
    inicio: row.inicio,
    fim: row.fim,
    participantes: row.participantes,
    situacao: row.situacao,
    chaveIdempotencia: row.chaveIdempotencia ?? null,
    criadoEm: row.criadoEm,
    atualizadoEm: row.atualizadoEm,
    cliente: { id: toId(row.clienteId), nome: row.clienteNome },
    sala: {
      id: toId(row.salaId),
      nome: row.salaNome,
      capacidade: row.salaCapacidade,
      unidadeId: toId(row.unidadeId),
      unidadeNome: row.unidadeNome,
    },
  };
}

function transaction(db, fn, { retries = 4 } = {}) {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      db.exec('BEGIN IMMEDIATE');
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* já revertido */ }
      if (isBusy(e) && attempt < retries) { attempt++; sleepSync(10 * attempt); continue; }
      if (isBusy(e)) throw new ApiError(503, 'CONCORRENCIA', 'Banco ocupado; tente novamente.');
      throw e;
    }
  }
}

function registrarEvento(db, reservaId, tipo, ator, dados) {
  db.prepare('INSERT INTO reserva_eventos (reservaId, tipo, ator, dados) VALUES (?, ?, ?, ?)')
    .run(reservaId, tipo, ator ?? null, dados ? JSON.stringify(dados) : null);
}

export function eventosDaReserva(db, reservaId) {
  return db.prepare('SELECT id, reservaId, tipo, ator, dados, criadoEm FROM reserva_eventos WHERE reservaId = ? ORDER BY id')
    .all(reservaId).map((r) => ({
      id: toId(r.id), reservaId: toId(r.reservaId), tipo: r.tipo, ator: r.ator ?? null,
      dados: r.dados ? JSON.parse(r.dados) : null, criadoEm: r.criadoEm,
    }));
}

// --- unidades -------------------------------------------------------------

export function criarUnidade(db, { nome, endereco }) {
  const info = db.prepare('INSERT INTO unidades (nome, endereco) VALUES (?, ?)').run(nome, endereco ?? null);
  return buscarUnidade(db, Number(info.lastInsertRowid));
}

export function buscarUnidade(db, id) {
  const row = db.prepare('SELECT id, nome, endereco, criadoEm FROM unidades WHERE id = ?').get(id);
  return row ? { ...row, id: toId(row.id) } : null;
}

export function listarUnidades(db) {
  return db.prepare('SELECT id, nome, endereco, criadoEm FROM unidades ORDER BY id').all().map((r) => ({ ...r, id: toId(r.id) }));
}

// --- salas ----------------------------------------------------------------

export function criarSala(db, { unidadeId, nome, capacidade, situacao }) {
  return transaction(db, () => {
    const unidade = db.prepare('SELECT id FROM unidades WHERE id = ?').get(unidadeId);
    if (!unidade) throw new ApiError(400, 'UNIDADE_INEXISTENTE', `Unidade ${unidadeId} não existe.`, { unidadeId });
    const info = db.prepare('INSERT INTO salas (unidadeId, nome, capacidade, situacao) VALUES (?, ?, ?, ?)')
      .run(unidadeId, nome, capacidade, situacao ?? 'DISPONIVEL');
    return buscarSala(db, Number(info.lastInsertRowid));
  });
}

export function buscarSala(db, id) {
  const row = db.prepare(`
    SELECT s.id, s.unidadeId, s.nome, s.capacidade, s.situacao, s.criadoEm, s.atualizadoEm, u.nome AS unidadeNome
    FROM salas s JOIN unidades u ON u.id = s.unidadeId WHERE s.id = ?
  `).get(id);
  if (!row) return null;
  return { ...row, id: toId(row.id), unidadeId: toId(row.unidadeId) };
}

export function listarSalas(db, { unidadeId } = {}) {
  const sql = `
    SELECT s.id, s.unidadeId, s.nome, s.capacidade, s.situacao, s.criadoEm, s.atualizadoEm, u.nome AS unidadeNome
    FROM salas s JOIN unidades u ON u.id = s.unidadeId`;
  const rows = unidadeId ? db.prepare(`${sql} WHERE s.unidadeId = ? ORDER BY s.id`).all(unidadeId) : db.prepare(`${sql} ORDER BY s.id`).all();
  return rows.map((r) => ({ ...r, id: toId(r.id), unidadeId: toId(r.unidadeId) }));
}

export function atualizarSala(db, id, { nome, capacidade, situacao }) {
  return transaction(db, () => {
    const atual = buscarSala(db, id);
    if (!atual) throw new ApiError(404, 'SALA_INEXISTENTE', `Sala ${id} não existe.`, { salaId: id });
    db.prepare(`UPDATE salas SET nome=?, capacidade=?, situacao=?, atualizadoEm=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
      .run(nome === undefined ? atual.nome : nome, capacidade === undefined ? atual.capacidade : capacidade, situacao === undefined ? atual.situacao : situacao, id);
    return buscarSala(db, id);
  });
}

export function salasDisponiveis(db, { de, ate, capacidadeMinima = 1, unidadeId = null }) {
  const sql = `
    SELECT s.id, s.unidadeId, s.nome, s.capacidade, s.situacao, s.criadoEm, s.atualizadoEm, u.nome AS unidadeNome
    FROM salas s JOIN unidades u ON u.id = s.unidadeId
    WHERE s.situacao = 'DISPONIVEL' AND s.capacidade >= ? AND (? IS NULL OR s.unidadeId = ?)
      AND NOT EXISTS (SELECT 1 FROM reservas r WHERE r.salaId = s.id AND r.situacao <> 'CANCELADA' AND r.inicio < ? AND r.fim > ?)
    ORDER BY s.id`;
  return db.prepare(sql).all(capacidadeMinima, unidadeId, unidadeId, ate, de).map((r) => ({ ...r, id: toId(r.id), unidadeId: toId(r.unidadeId) }));
}

// --- clientes -------------------------------------------------------------

export function criarCliente(db, { nome, email, telefone, documento }) {
  try {
    const token = `wk_${randomBytes(24).toString('hex')}`;
    const info = db.prepare('INSERT INTO clientes (nome, email, telefone, documento, token) VALUES (?, ?, ?, ?, ?)')
      .run(nome, email ?? null, telefone ?? null, documento ?? null, token);
    return { ...buscarCliente(db, Number(info.lastInsertRowid)), token }; // token só na criação
  } catch (e) {
    if (e && typeof e.message === 'string' && e.message.includes('UNIQUE') && e.message.includes('email')) {
      throw new ApiError(409, 'EMAIL_DUPLICADO', `Já existe um cliente com o e-mail "${email}".`, { email });
    }
    throw e;
  }
}

export function buscarCliente(db, id) {
  const row = db.prepare('SELECT id, nome, email, telefone, documento, criadoEm FROM clientes WHERE id = ?').get(id);
  return row ? { ...row, id: toId(row.id) } : null;
}

// --- reservas -------------------------------------------------------------

const CONFLITO_SQL = `SELECT id FROM reservas WHERE salaId = ? AND situacao <> 'CANCELADA' AND inicio < ? AND fim > ? LIMIT 1`;

function payloadHashDe({ clienteId, salaId, inicio, fim, participantes }) {
  return createHash('sha256').update(JSON.stringify({
    clienteId: Number(clienteId), salaId: Number(salaId), inicio, fim, participantes: Number(participantes),
  })).digest('hex');
}

// Regra de conflito EXPLICITA: reserva BLOQUEIA se situacao <> 'CANCELADA' E sobrepoe [inicio,fim).
// apenas CANCELADA libera; contiguos (fim == inicio do outro) permitidos.
export function criarReserva(db, { clienteId, salaId, inicio, fim, participantes, chaveIdempotencia, ator = null }) {
  const payloadHash = payloadHashDe({ clienteId, salaId, inicio, fim, participantes });
  return transaction(db, () => {
    if (chaveIdempotencia) {
      const existente = db.prepare(`${RESERVA_SELECT} WHERE r.clienteId = ? AND r.chaveIdempotencia = ?`).get(clienteId, chaveIdempotencia);
      if (existente) {
        if (existente.payloadHash && existente.payloadHash !== payloadHash) {
          throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSE', 'A mesma Idempotency-Key foi usada com um payload diferente.', { chaveIdempotencia });
        }
        return { reserva: mapReserva(existente), replayed: true };
      }
    }

    if (!db.prepare('SELECT id FROM clientes WHERE id = ?').get(clienteId)) throw new ApiError(400, 'CLIENTE_INEXISTENTE', `Cliente ${clienteId} não existe.`, { clienteId });
    const sala = db.prepare('SELECT id, capacidade, situacao FROM salas WHERE id = ?').get(salaId);
    if (!sala) throw new ApiError(400, 'SALA_INEXISTENTE', `Sala ${salaId} não existe.`, { salaId });
    if (sala.situacao !== 'DISPONIVEL') throw new ApiError(409, 'SALA_INDISPONIVEL', `Sala ${salaId} está temporariamente indisponível.`, { salaId });
    if (participantes > sala.capacidade) throw new ApiError(409, 'CAPACIDADE_EXCEDIDA', `A sala comporta no máximo ${sala.capacidade} participantes; pedido: ${participantes}.`, { salaId, capacidade: sala.capacidade, participantes });

    const conflito = db.prepare(CONFLITO_SQL).get(salaId, fim, inicio);
    if (conflito) throw new ApiError(409, 'CONFLITO_HORARIO', 'Já existe uma reserva ativa nesta sala que conflita com o período solicitado.', { salaId, inicio, fim, reservaConflitanteId: Number(conflito.id) });

    const info = db.prepare(`INSERT INTO reservas (clienteId, salaId, inicio, fim, participantes, situacao, chaveIdempotencia, payloadHash) VALUES (?, ?, ?, ?, ?, 'AGENDADA', ?, ?)`)
      .run(clienteId, salaId, inicio, fim, participantes, chaveIdempotencia ?? null, chaveIdempotencia ? payloadHash : null);

    const reservaId = Number(info.lastInsertRowid);
    registrarEvento(db, reservaId, 'CRIADA', ator, { clienteId, salaId, inicio, fim, participantes });
    return { reserva: buscarReserva(db, reservaId), replayed: false };
  });
}

export function buscarReserva(db, id) {
  return mapReserva(db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(id));
}

export function cancelarReserva(db, id, ator = null) {
  return transaction(db, () => {
    const atual = db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(id);
    if (!atual) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${id} não existe.`, { reservaId: id });
    if (atual.situacao === 'CANCELADA') return { reserva: mapReserva(atual), jaCancelada: true };
    if (atual.situacao === 'REALIZADA') throw new ApiError(409, 'RESERVA_REALIZADA', 'Reserva já realizada não pode ser cancelada.', { reservaId: id });
    db.prepare(`UPDATE reservas SET situacao='CANCELADA', atualizadoEm=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(id);
    registrarEvento(db, id, 'CANCELADA', ator, { situacaoAnterior: atual.situacao });
    return { reserva: buscarReserva(db, id), jaCancelada: false };
  });
}

export function realizarReserva(db, id, ator = null) {
  return transaction(db, () => {
    const atual = db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(id);
    if (!atual) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${id} não existe.`, { reservaId: id });
    if (atual.situacao === 'CANCELADA') throw new ApiError(409, 'RESERVA_CANCELADA', 'Reserva cancelada não pode ser realizada.', { reservaId: id });
    if (atual.situacao === 'REALIZADA') return { reserva: mapReserva(atual), jaRealizada: true };
    db.prepare(`UPDATE reservas SET situacao='REALIZADA', atualizadoEm=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(id);
    registrarEvento(db, id, 'REALIZADA', ator, { situacaoAnterior: atual.situacao });
    return { reserva: buscarReserva(db, id), jaRealizada: false };
  });
}

export function reservasDoCliente(db, clienteId, { de = null, ate = null, situacao = null } = {}) {
  const condicoes = ['r.clienteId = ?'];
  const params = [clienteId];
  if (de && ate) { condicoes.push('r.inicio < ? AND r.fim > ?'); params.push(ate, de); }
  if (situacao) { condicoes.push('r.situacao = ?'); params.push(situacao); }
  return db.prepare(`${RESERVA_SELECT} WHERE ${condicoes.join(' AND ')} ORDER BY r.inicio, r.id`).all(...params).map(mapReserva);
}

export function reservasDaSala(db, salaId, { de, ate, situacao = null }) {
  const condicoes = ['r.salaId = ?', 'r.inicio < ? AND r.fim > ?'];
  const params = [salaId, ate, de];
  if (situacao) { condicoes.push('r.situacao = ?'); params.push(situacao); }
  return db.prepare(`${RESERVA_SELECT} WHERE ${condicoes.join(' AND ')} ORDER BY r.inicio, r.id`).all(...params).map(mapReserva);
}

export function relatorioReservasPorSala(db, { de, ate, unidadeId = null }) {
  const sql = `
    SELECT s.id AS salaId, s.nome AS salaNome, s.unidadeId AS unidadeId, u.nome AS unidadeNome, s.capacidade,
      COALESCE(SUM(CASE WHEN r.id IS NOT NULL AND r.situacao <> 'CANCELADA' THEN 1 ELSE 0 END),0) AS quantidadeReservas,
      COALESCE(SUM(CASE WHEN r.situacao='AGENDADA' THEN 1 ELSE 0 END),0) AS agendadas,
      COALESCE(SUM(CASE WHEN r.situacao='REALIZADA' THEN 1 ELSE 0 END),0) AS realizadas,
      COALESCE(SUM(CASE WHEN r.situacao='CANCELADA' THEN 1 ELSE 0 END),0) AS canceladas
    FROM salas s JOIN unidades u ON u.id = s.unidadeId
    LEFT JOIN reservas r ON r.salaId = s.id AND r.inicio < ? AND r.fim > ?
    WHERE (? IS NULL OR s.unidadeId = ?)
    GROUP BY s.id, s.nome, s.unidadeId, u.nome, s.capacidade ORDER BY s.id`;
  const rows = db.prepare(sql).all(ate, de, unidadeId, unidadeId);
  const salas = rows.map((r) => ({
    salaId: toId(r.salaId), salaNome: r.salaNome, unidadeId: toId(r.unidadeId), unidadeNome: r.unidadeNome, capacidade: r.capacidade,
    quantidadeReservas: r.quantidadeReservas, quantidadeRealizadas: r.realizadas,
    porSituacao: { AGENDADA: r.agendadas, REALIZADA: r.realizadas, CANCELADA: r.canceladas },
  }));
  const totais = salas.reduce((acc, s) => {
    acc.quantidadeReservas += s.quantidadeReservas;
    acc.quantidadeRealizadas += s.quantidadeRealizadas;
    acc.porSituacao.AGENDADA += s.porSituacao.AGENDADA;
    acc.porSituacao.REALIZADA += s.porSituacao.REALIZADA;
    acc.porSituacao.CANCELADA += s.porSituacao.CANCELADA;
    return acc;
  }, { quantidadeReservas: 0, quantidadeRealizadas: 0, porSituacao: { AGENDADA: 0, REALIZADA: 0, CANCELADA: 0 } });
  return { salas, totais };
}
