// Servidor HTTP nativo (node:http). Sem dependências externas.
//
// Exporta `createServer` para testes; quando executado diretamente, escuta em PORT (padrão 3000).
//
// Segurança: cabeçalhos de segurança em todas as respostas; CORS opcional via WORKHUB_CORS_ORIGIN;
// auth opcional via WORKHUB_AUTH_REQUIRED=1 + WORKHUB_ADMIN_TOKEN (ver src/auth.js).

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './db.js';
import { createRouter } from './app.js';
import { ApiError, sendJson } from './http.js';
import { authConfig } from './auth.js';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export function createServer({ dbPath = process.env.WORKHUB_DB ?? 'workhub.db', db = null, cfg = null } = {}) {
  const database = db ?? openDatabase(dbPath);
  const authCfg = cfg ?? authConfig(process.env);
  const router = createRouter(database, { cfg: authCfg });
  const corsOrigin = process.env.WORKHUB_CORS_ORIGIN ?? null;

  const server = http.createServer(async (req, res) => {
    // Cabeçalhos de segurança + no-store (API de dados) em tudo.
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    res.setHeader('Cache-Control', 'no-store');
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }

    // Preflight CORS
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      const { handler, params, pathMatched } = router.match(req.method ?? 'GET', pathname);
      if (!handler) {
        if (pathMatched) {
          sendJson(res, 405, { erro: { codigo: 'METODO_NAO_PERMITIDO', mensagem: `Método ${req.method} não permitido nesta rota.` } });
        } else {
          sendJson(res, 404, { erro: { codigo: 'ROTA_NAO_ENCONTRADA', mensagem: `Rota ${req.method} ${pathname} não encontrada.` } });
        }
        return;
      }
      await handler(req, res, { params, query: url.searchParams });
    } catch (e) {
      if (e instanceof ApiError) {
        sendJson(res, e.status, { erro: { codigo: e.codigo, mensagem: e.mensagem, ...(e.detalhes !== undefined ? { detalhes: e.detalhes } : {}) } });
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('UNIQUE constraint failed')) {
        sendJson(res, 409, { erro: { codigo: 'DUPLICADO', mensagem: 'Registro duplicado.', detalhes: msg } });
        return;
      }
      if (msg.includes('FOREIGN KEY constraint failed')) {
        sendJson(res, 400, { erro: { codigo: 'REFERENCIA_INVALIDA', mensagem: 'Referência a registro inexistente.', detalhes: msg } });
        return;
      }
      if (msg.includes('SQLITE_BUSY')) {
        sendJson(res, 503, { erro: { codigo: 'CONCORRENCIA', mensagem: 'Banco ocupado; tente novamente.' } });
        return;
      }
      console.error('[workhub] erro interno:', e);
      sendJson(res, 500, { erro: { codigo: 'ERRO_INTERNO', mensagem: msg } });
    }
  });

  return {
    server,
    db: database,
    listen(port = 0, host = '0.0.0.0') {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    close() {
      return new Promise((resolve) => {
        try { server.closeAllConnections?.(); } catch { /* noop */ }
        server.close(() => { try { database.close(); } catch { /* noop */ } resolve(); });
      });
    },
  };
}

const invokedDirectly = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (invokedDirectly) {
  const app = createServer({ dbPath: process.env.WORKHUB_DB ?? 'workhub.db' });
  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, process.env.HOST ?? '0.0.0.0').then((addr) => {
    console.log(`WorkHub API escutando em http://localhost:${addr.port}`);
    console.log(`Banco: ${process.env.WORKHUB_DB ?? 'workhub.db'}`);
    console.log(`Auth: ${app ? (process.env.WORKHUB_AUTH_REQUIRED === '1' ? 'ATIVA' : 'desativada') : '?'}`);
    console.log('OpenAPI: GET /openapi.json');
  });
}
