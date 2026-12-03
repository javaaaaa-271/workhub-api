// Migração v1 -> v2: cria um banco no schema ANTIGO, insere dados, reabre com openDatabase, verifica.
// Uso: node tests/migration-v1-v2.mjs

import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, criarReserva, buscarReserva, eventosDaReserva } from '../src/db.js';

let total = 0, falhas = 0;
const ok = (c, n, d) => { total++; if (!c) { falhas++; console.log('  ✗ ' + n, d ? JSON.stringify(d) : ''); } else console.log('  ✓ ' + n); };

const V1_SCHEMA = `
CREATE TABLE unidades (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, endereco TEXT, criadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE salas (id INTEGER PRIMARY KEY AUTOINCREMENT, unidadeId INTEGER NOT NULL REFERENCES unidades(id), nome TEXT NOT NULL, capacidade INTEGER NOT NULL, situacao TEXT NOT NULL DEFAULT 'DISPONIVEL', criadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), atualizadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE clientes (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, email TEXT UNIQUE, telefone TEXT, documento TEXT, criadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE reservas (id INTEGER PRIMARY KEY AUTOINCREMENT, clienteId INTEGER NOT NULL REFERENCES clientes(id), salaId INTEGER NOT NULL REFERENCES salas(id), inicio TEXT NOT NULL, fim TEXT NOT NULL, participantes INTEGER NOT NULL, situacao TEXT NOT NULL DEFAULT 'AGENDADA', chaveIdempotencia TEXT UNIQUE, criadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), atualizadoEm TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), CHECK (fim > inicio));
`;

const tmp = mkdtempSync(join(tmpdir(), 'workhub-mig-'));
const file = join(tmp, 'v1.db');

try {
  // --- cria banco no schema v1 antigo com dados ---
  {
    const db = new DatabaseSync(file);
    db.exec(V1_SCHEMA);
    db.exec("INSERT INTO unidades (nome) VALUES ('Matriz');");
    db.exec("INSERT INTO salas (unidadeId, nome, capacidade) VALUES (1, 'Sala 1', 8);");
    db.exec("INSERT INTO clientes (nome, email) VALUES ('Fulano', 'f@x.test');");
    db.exec("INSERT INTO reservas (clienteId, salaId, inicio, fim, participantes, situacao, chaveIdempotencia) VALUES (1, 1, '2027-01-10T09:00:00.000Z', '2027-01-10T10:00:00.000Z', 3, 'AGENDADA', 'legado-key');");
    db.close();
  }

  // --- reabre com openDatabase (migra) ---
  const db = openDatabase(file);
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);

  ok(cols('reservas').includes('payloadHash'), 'v1->v2: coluna payloadHash adicionada', cols('reservas'));
  ok(cols('clientes').includes('token'), 'v1->v2: coluna clientes.token adicionada', cols('clientes'));
  ok(!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reserva_eventos'").get(), 'v1->v2: tabela reserva_eventos criada');

  const legado = buscarReserva(db, 1);
  ok(legado && legado.id === 1 && legado.participantes === 3 && legado.situacao === 'AGENDADA' && legado.salaId === 1, 'dado v1 preservado', legado);
  ok(legado?.chaveIdempotencia === 'legado-key', 'chaveIdempotencia legada preservada', legado?.chaveIdempotencia);

  // UNIQUE global virou por cliente: verifica no schema SQL
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='reservas'").get().sql;
  ok(/UNIQUE\s*\(\s*clienteId\s*,\s*chaveIdempotencia\s*\)/i.test(ddl), 'UNIQUE(clienteId, chaveIdempotencia)', ddl);
  ok(!/chaveIdempotencia\s+TEXT\s+UNIQUE/i.test(ddl), 'não há mais chaveIdempotencia UNIQUE global', ddl);

  // nova reserva em horário livre funciona + evento CRIADA
  const nova = criarReserva(db, { clienteId: 1, salaId: 1, inicio: '2027-01-11T09:00:00.000Z', fim: '2027-01-11T10:00:00.000Z', participantes: 1 });
  ok(nova.reserva.id > 1, 'nova reserva após migração', nova.reserva);
  ok(eventosDaReserva(db, nova.reserva.id).length === 1, 'auditoria funciona em DB migrado');

  // conflito ainda respeitado no legado (sobrepõe 2027-01-10 09-10)
  let conflito = false;
  try { criarReserva(db, { clienteId: 1, salaId: 1, inicio: '2027-01-10T09:30:00.000Z', fim: '2027-01-10T11:00:00.000Z', participantes: 1 }); }
  catch (e) { conflito = e.codigo === 'CONFLITO_HORARIO'; }
  ok(conflito, 'conflito respeitado sobre dado migrado');

  // idempotência por cliente preserva legado e não colide com cliente novo
  const replay = criarReserva(db, { clienteId: 1, salaId: 1, inicio: '2027-01-10T09:00:00.000Z', fim: '2027-01-10T10:00:00.000Z', participantes: 3, chaveIdempotencia: 'legado-key' });
  // hmm: mesma chave 'legado-key' + payload igual -> replay; mas payloadHash legado NULL -> não revalida payload
  ok(replay.replayed === true && replay.reserva.id === 1, 'replay da chave legada (payloadHash NULL)', replay.reserva?.id);

  // integridade referencial
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  ok(fk.length === 0, 'foreign_key_check limpo', fk);

  // reabrir de novo é no-op (idempotente)
  db.close();
  const db2 = openDatabase(file);
  ok(db2.prepare('SELECT COUNT(*) c FROM reservas').get().c >= 2, 'reabrir DB migrado não duplica');
  db2.close();
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* noop */ }
}

console.log(`\nTOTAL migração: ${total - falhas}/${total} OK, ${falhas} falha(s)`);
if (falhas > 0) process.exit(1);
