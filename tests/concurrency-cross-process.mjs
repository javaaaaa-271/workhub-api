// Concorrência CROSS-PROCESS: dois servidores (processos separados) na MESMA sala, MESMO banco SQLite em arquivo.
// Prova que não são só "dois usuários no mesmo processo" — o lock transacional segura entre processos.
//
// Uso: node tests/concurrency-cross-process.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = join(__dirname, '..', 'src', 'server.js');

const N = 12;
const tmp = mkdtempSync(join(tmpdir(), 'workhub-xproc-'));
const dbFile = join(tmp, 'shared.db');

function startServer(port) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', WORKHUB_DB: dbFile, WORKHUB_AUTH_REQUIRED: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => { const s = d.toString(); if (!s.includes('ExperimentalWarning')) process.stderr.write(s); });
  return child;
}

async function waitReady(base, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(base + '/saude');
      if (r.ok) return;
    } catch { /* ainda subindo */ }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`servidor não ficou pronto: ${base}`);
}

const post = (base, path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

async function main() {
  // Pré-inicializa o schema no arquivo ANTES de subir os dois processos (evita corrida de criação).
  { const init = openDatabase(dbFile); init.close(); }

  const a = startServer(4311);
  const b = startServer(4312);
  const baseA = 'http://127.0.0.1:4311';
  const baseB = 'http://127.0.0.1:4312';

  try {
    await Promise.all([waitReady(baseA), waitReady(baseB)]);

    // setup via processo A
    const u = await post(baseA, '/unidades', { nome: 'X' });
    const s = await post(baseA, '/salas', { unidadeId: u.body.id, nome: 'Sala', capacidade: 99 });
    const c = await post(baseA, '/clientes', { nome: 'C' });
    const salaId = s.body.id;
    const clienteId = c.body.id;

    const payload = { clienteId, salaId, inicio: '2027-07-10T09:00:00Z', fim: '2027-07-10T10:00:00Z', participantes: 1 };

    // dispara N simultâneas, metade em cada processo
    const jobs = Array.from({ length: N }, (_, i) => post(i % 2 ? baseA : baseB, '/reservas', payload));
    const results = await Promise.all(jobs);
    const created = results.filter((x) => x.status === 201).length;
    const conflict = results.filter((x) => x.status === 409).length;

    // conta no banco via listagem (processo A)
    const list = await fetch(`${baseA}/salas/${salaId}/reservas?de=2027-07-10T00:00:00Z&ate=2027-07-10T23:59:00Z`).then((r) => r.json());

    const totalOk = created === 1 && conflict === N - 1 && list.length === 1;
    console.log(JSON.stringify({
      processos: 2, paralelas: N, confirmadas: created, conflito: conflict, noBanco: list.length,
    }, null, 2));
    console.log(totalOk ? '\nCROSS-PROCESS CONCURRENCY: OK' : '\nCROSS-PROCESS CONCURRENCY: FALHOU');
    if (!totalOk) process.exitCode = 1;
  } finally {
    a.kill('SIGKILL');
    b.kill('SIGKILL');
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

main().catch((e) => { console.error('Erro fatal:', e); process.exit(1); });
