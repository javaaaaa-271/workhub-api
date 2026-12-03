// Camada de dados sobre o SQLite nativo do Node (node:sqlite). Sem dependências externas.
//
// Consistência / concorrência:
//  - `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout`;
//  - operações que verificam e gravam rodam dentro de uma transação `BEGIN IMMEDIATE`,
//    que adquire o lock de escrita ANTES da verificação de conflito; como o Node executa
//    o código síncrono de forma serializada e o SQLite só permite um escritor por vez,
//    duas reservas incompatíveis nunca são confirmadas ao mesmo tempo;
//  - idempotência via coluna UNIQUE `chaveIdempotencia`, verificada dentro da mesma transação.

import { DatabaseSync } from 'node:sqlite';
import { ApiError } from './http.js';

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
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS reservas (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  clienteId INTEGER NOT NULL REFERENCES clientes(id) ON DELETE RESTRICT,
  salaId    INTEGER NOT NULL REFERENCES salas(id) ON DELETE RESTRICT,
  inicio    TEXT NOT NULL,                 -- ISO 8601 UTC, ex.: 2026-12-03T09:00:00.000Z
  fim       TEXT NOT NULL,                 -- ISO 8601 UTC; sempre > inicio
  participantes INTEGER NOT NULL CHECK (participantes > 0),
  situacao  TEXT NOT NULL DEFAULT 'AGENDADA' CHECK (situacao IN ('AGENDADA','REALIZADA','CANCELADA')),
  chaveIdempotencia TEXT UNIQUE,
  criadoEm  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  atualizadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (fim > inicio)
);

CREATE INDEX IF NOT EXISTS idx_reservas_sala_periodo ON reservas(salaId, inicio, fim);
CREATE INDEX IF NOT EXISTS idx_reservas_cliente ON reservas(clienteId, inicio);
CREATE INDEX IF NOT EXISTS idx_reservas_situacao ON reservas(situacao);
`;

export function openDatabase(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(SCHEMA);
  return db;
}

// --- helpers --------------------------------------------------------------

function toId(v) { return Number(v); }

const RESERVA_SELECT = `
  SELECT r.id, r.clienteId, r.salaId, r.inicio, r.fim, r.participantes, r.situacao,
         r.chaveIdempotencia, r.criadoEm, r.atualizadoEm,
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

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* já revertido */ }
    if (e && typeof e.message === 'string' && e.message.includes('SQLITE_BUSY')) {
      throw new ApiError(503, 'CONCORRENCIA', 'Não foi possível obter acesso exclusivo; tente novamente.');
    }
    throw e;
  }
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
  return db.prepare('SELECT id, nome, endereco, criadoEm FROM unidades ORDER BY id').all()
    .map((r) => ({ ...r, id: toId(r.id) }));
}

// --- salas ----------------------------------------------------------------

export function criarSala(db, { unidadeId, nome, capacidade, situacao }) {
  return transaction(db, () => {
    const unidade = db.prepare('SELECT id FROM unidades WHERE id = ?').get(unidadeId);
    if (!unidade) throw new ApiError(400, 'UNIDADE_INEXISTENTE', `Unidade ${unidadeId} não existe.`, { unidadeId });
    const info = db.prepare(
      'INSERT INTO salas (unidadeId, nome, capacidade, situacao) VALUES (?, ?, ?, ?)',
    ).run(unidadeId, nome, capacidade, situacao ?? 'DISPONIVEL');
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
    FROM salas s JOIN unidades u ON u.id = s.unidadeId
  `;
  const rows = unidadeId
    ? db.prepare(`${sql} WHERE s.unidadeId = ? ORDER BY s.id`).all(unidadeId)
    : db.prepare(`${sql} ORDER BY s.id`).all();
  return rows.map((r) => ({ ...r, id: toId(r.id), unidadeId: toId(r.unidadeId) }));
}

export function atualizarSala(db, id, { nome, capacidade, situacao }) {
  return transaction(db, () => {
    const atual = buscarSala(db, id);
    if (!atual) throw new ApiError(404, 'SALA_INEXISTENTE', `Sala ${id} não existe.`, { salaId: id });
    const novoNome = nome === undefined ? atual.nome : nome;
    const novaCapacidade = capacidade === undefined ? atual.capacidade : capacidade;
    const novaSituacao = situacao === undefined ? atual.situacao : situacao;
    db.prepare(`
      UPDATE salas
      SET nome = ?, capacidade = ?, situacao = ?, atualizadoEm = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id = ?
    `).run(novoNome, novaCapacidade, novaSituacao, id);
    return buscarSala(db, id);
  });
}

// Salas disponíveis para o intervalo [de, ate): situação DISPONIVEL e sem reserva ativa sobreposta.
export function salasDisponiveis(db, { de, ate, capacidadeMinima = 1, unidadeId = null }) {
  const sql = `
    SELECT s.id, s.unidadeId, s.nome, s.capacidade, s.situacao, s.criadoEm, s.atualizadoEm, u.nome AS unidadeNome
    FROM salas s JOIN unidades u ON u.id = s.unidadeId
    WHERE s.situacao = 'DISPONIVEL'
      AND s.capacidade >= ?
      AND (? IS NULL OR s.unidadeId = ?)
      AND NOT EXISTS (
        SELECT 1 FROM reservas r
        WHERE r.salaId = s.id
          AND r.situacao <> 'CANCELADA'
          AND r.inicio < ? AND r.fim > ?
      )
    ORDER BY s.id
  `;
  return db.prepare(sql).all(capacidadeMinima, unidadeId, unidadeId, ate, de)
    .map((r) => ({ ...r, id: toId(r.id), unidadeId: toId(r.unidadeId) }));
}

// --- clientes -------------------------------------------------------------

export function criarCliente(db, { nome, email, telefone, documento }) {
  try {
    const info = db.prepare(
      'INSERT INTO clientes (nome, email, telefone, documento) VALUES (?, ?, ?, ?)',
    ).run(nome, email ?? null, telefone ?? null, documento ?? null);
    return buscarCliente(db, Number(info.lastInsertRowid));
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

const CONFLITO_SQL = `
  SELECT id FROM reservas
  WHERE salaId = ? AND situacao <> 'CANCELADA' AND inicio < ? AND fim > ?
  LIMIT 1
`;

// Criação atômica: tudo dentro de uma única transação BEGIN IMMEDIATE.
// Recheca cliente, sala, disponibilidade, capacidade e conflito de horário após obter o lock de escrita.
export function criarReserva(db, { clienteId, salaId, inicio, fim, participantes, chaveIdempotencia }) {
  return transaction(db, () => {
    // Idempotência: mesma chave -> devolve a reserva já criada, sem duplicar.
    if (chaveIdempotencia) {
      const existente = db.prepare(`${RESERVA_SELECT} WHERE r.chaveIdempotencia = ?`).get(chaveIdempotencia);
      if (existente) return { reserva: mapReserva(existente), replayed: true };
    }

    const cliente = db.prepare('SELECT id FROM clientes WHERE id = ?').get(clienteId);
    if (!cliente) throw new ApiError(400, 'CLIENTE_INEXISTENTE', `Cliente ${clienteId} não existe.`, { clienteId });

    const sala = db.prepare('SELECT id, capacidade, situacao FROM salas WHERE id = ?').get(salaId);
    if (!sala) throw new ApiError(400, 'SALA_INEXISTENTE', `Sala ${salaId} não existe.`, { salaId });

    if (sala.situacao !== 'DISPONIVEL') {
      throw new ApiError(409, 'SALA_INDISPONIVEL', `Sala ${salaId} está temporariamente indisponível.`, { salaId });
    }

    if (participantes > sala.capacidade) {
      throw new ApiError(409, 'CAPACIDADE_EXCEDIDA',
        `A sala comporta no máximo ${sala.capacidade} participantes; pedido: ${participantes}.`,
        { salaId, capacidade: sala.capacidade, participantes });
    }

    // Conflito de horário reverificado DENTRO da transação (após o lock de escrita).
    // Interseção de intervalos [inicio, fim): conflito se inicio < fimExistente AND fim > inicioExistente.
    // Reservas CANCELADA não bloqueiam. Encontros contíguos (fim == inicio do outro) são permitidos.
    const conflito = db.prepare(CONFLITO_SQL).get(salaId, fim, inicio);
    if (conflito) {
      throw new ApiError(409, 'CONFLITO_HORARIO',
        'Já existe uma reserva ativa nesta sala que conflita com o período solicitado.',
        { salaId, inicio, fim, reservaConflitanteId: Number(conflito.id) });
    }

    const info = db.prepare(
      `INSERT INTO reservas (clienteId, salaId, inicio, fim, participantes, situacao, chaveIdempotencia)
       VALUES (?, ?, ?, ?, ?, 'AGENDADA', ?)`,
    ).run(clienteId, salaId, inicio, fim, participantes, chaveIdempotencia ?? null);

    const criada = db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(Number(info.lastInsertRowid));
    return { reserva: mapReserva(criada), replayed: false };
  });
}

export function buscarReserva(db, id) {
  return mapReserva(db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(id));
}

// Cancelamento atômico. CANCELADA não bloqueia novos agendamentos. Idempotente para já cancelada.
export function cancelarReserva(db, id) {
  return transaction(db, () => {
    const atual = db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(id);
    if (!atual) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${id} não existe.`, { reservaId: id });
    if (atual.situacao === 'CANCELADA') return { reserva: mapReserva(atual), jaCancelada: true };
    if (atual.situacao === 'REALIZADA') {
      throw new ApiError(409, 'RESERVA_REALIZADA', 'Reserva já realizada não pode ser cancelada.', { reservaId: id });
    }
    db.prepare(`UPDATE reservas SET situacao = 'CANCELADA', atualizadoEm = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(id);
    return { reserva: buscarReserva(db, id), jaCancelada: false };
  });
}

// Marca como REALIZADA (só a partir de AGENDADA). Não obrigatório pelo enunciado, mas permite o estado REALIZADA.
export function realizarReserva(db, id) {
  return transaction(db, () => {
    const atual = db.prepare(`${RESERVA_SELECT} WHERE r.id = ?`).get(id);
    if (!atual) throw new ApiError(404, 'RESERVA_INEXISTENTE', `Reserva ${id} não existe.`, { reservaId: id });
    if (atual.situacao === 'CANCELADA') throw new ApiError(409, 'RESERVA_CANCELADA', 'Reserva cancelada não pode ser realizada.', { reservaId: id });
    if (atual.situacao === 'REALIZADA') return { reserva: mapReserva(atual), jaRealizada: true };
    db.prepare(`UPDATE reservas SET situacao = 'REALIZADA', atualizadoEm = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(id);
    return { reserva: buscarReserva(db, id), jaRealizada: false };
  });
}

export function reservasDoCliente(db, clienteId, { de = null, ate = null, situacao = null } = {}) {
  const condicoes = ['r.clienteId = ?'];
  const params = [clienteId];
  if (de && ate) { condicoes.push('r.inicio < ? AND r.fim > ?'); params.push(ate, de); }
  if (situacao) { condicoes.push('r.situacao = ?'); params.push(situacao); }
  const rows = db.prepare(`${RESERVA_SELECT} WHERE ${condicoes.join(' AND ')} ORDER BY r.inicio, r.id`).all(...params);
  return rows.map(mapReserva);
}

export function reservasDaSala(db, salaId, { de, ate, situacao = null }) {
  const condicoes = ['r.salaId = ?', 'r.inicio < ? AND r.fim > ?'];
  const params = [salaId, ate, de];
  if (situacao) { condicoes.push('r.situacao = ?'); params.push(situacao); }
  const rows = db.prepare(`${RESERVA_SELECT} WHERE ${condicoes.join(' AND ')} ORDER BY r.inicio, r.id`).all(...params);
  return rows.map(mapReserva);
}

// Relatório: para cada sala, quantidade de reservas no período (sobreposição com [de, ate)).
// `quantidadeReservas`/`realizadas`... breakdown por situação incluído. Reservas CANCELADA contadas
// apenas em `canceladas`, fora do total `quantidadeReservas`. Salas sem reservas aparecem com zero.
export function relatorioReservasPorSala(db, { de, ate, unidadeId = null }) {
  const sql = `
    SELECT s.id AS salaId, s.nome AS salaNome, s.unidadeId AS unidadeId, u.nome AS unidadeNome, s.capacidade,
      COALESCE(SUM(CASE WHEN r.id IS NOT NULL AND r.situacao <> 'CANCELADA' THEN 1 ELSE 0 END), 0) AS quantidadeReservas,
      COALESCE(SUM(CASE WHEN r.situacao = 'AGENDADA'  THEN 1 ELSE 0 END), 0) AS agendadas,
      COALESCE(SUM(CASE WHEN r.situacao = 'REALIZADA' THEN 1 ELSE 0 END), 0) AS realizadas,
      COALESCE(SUM(CASE WHEN r.situacao = 'CANCELADA' THEN 1 ELSE 0 END), 0) AS canceladas
    FROM salas s
    JOIN unidades u ON u.id = s.unidadeId
    LEFT JOIN reservas r ON r.salaId = s.id AND r.inicio < ? AND r.fim > ?
    WHERE (? IS NULL OR s.unidadeId = ?)
    GROUP BY s.id, s.nome, s.unidadeId, u.nome, s.capacidade
    ORDER BY s.id
  `;
  const rows = db.prepare(sql).all(ate, de, unidadeId, unidadeId);
  const salas = rows.map((r) => ({
    salaId: toId(r.salaId),
    salaNome: r.salaNome,
    unidadeId: toId(r.unidadeId),
    unidadeNome: r.unidadeNome,
    capacidade: r.capacidade,
    quantidadeReservas: r.quantidadeReservas,
    quantidadeRealizadas: r.realizadas,
    porSituacao: { AGENDADA: r.agendadas, REALIZADA: r.realizadas, CANCELADA: r.canceladas },
  }));
  const totais = salas.reduce(
    (acc, s) => {
      acc.quantidadeReservas += s.quantidadeReservas;
      acc.quantidadeRealizadas += s.quantidadeRealizadas;
      acc.porSituacao.AGENDADA += s.porSituacao.AGENDADA;
      acc.porSituacao.REALIZADA += s.porSituacao.REALIZADA;
      acc.porSituacao.CANCELADA += s.porSituacao.CANCELADA;
      return acc;
    },
    { quantidadeReservas: 0, quantidadeRealizadas: 0, porSituacao: { AGENDADA: 0, REALIZADA: 0, CANCELADA: 0 } },
  );
  return { salas, totais };
}
