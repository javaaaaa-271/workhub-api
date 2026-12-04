// Servidor HTTP nativo (node:http). Sem dependências externas.
//
// Exporta createServer para testes; quando executado diretamente escuta em PORT (padrão 3000).
//
// Segurança/operação (nesta branch):
//  - cabeçalhos de segurança; CORS opcional (WORKHUB_CORS_ORIGIN); auth opt-in (src/auth.js);
//  - RATE LIMITING opcional por IP em rotas de escrita (WORKHUB_RATE_LIMIT_PER_MINUTE; 0=off);
//  - READINESS /ready + liveness /saude;
//  - correlação X-Request-Id + logging estruturado opcional (WORKHUB_LOG=1);
//  - GRACEFUL SHUTDOWN (SIGTERM/SIGINT) drenando conexões e fechando o banco.

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './db.js';
import { createRouter } from './app.js';
import { ApiError, sendJson } from './http.js';
import { authConfig } from './auth.js';
import { RateLimiter, AuthFailureLimiter } from './rateLimit.js';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

// (rate limiting agora em src/rateLimit.js — anti-DDoS / anti-brute-force)

export function createServer({ dbPath = process.env.WORKHUB_DB ?? 'workhub.db', db = null, cfg = null } = {}) {
  const database = db ?? openDatabase(dbPath);
  const authCfg = cfg ?? authConfig(process.env);
  const router = createRouter(database, { cfg: authCfg });
  const corsOrigin = process.env.WORKHUB_CORS_ORIGIN ?? null;
  const rateLimitPerMinute = Number(process.env.WORKHUB_RATE_LIMIT_PER_MINUTE ?? 0);
  const rateWindowMs = Number(process.env.WORKHUB_RATE_LIMIT_WINDOW_MS ?? 60_000);
  // anti-DDoS: rate limit por IP em TODAS as rotas (padrão off p/ compatibilidade; ligue em produção)
  const rateLimited = rateLimitPerMinute > 0 ? new RateLimiter({ limit: rateLimitPerMinute, windowMs: rateWindowMs }) : null;
  // anti-brute-force ("não conseguir entrar / tentar várias vezes"): bloqueio temporário por IP + tempo de reset
  const authMaxFailures = Number(process.env.WORKHUB_AUTH_MAX_FAILURES ?? 10);
  const authLockoutMs = Number(process.env.WORKHUB_AUTH_LOCKOUT_MS ?? 15 * 60_000);
  const authFail = new AuthFailureLimiter({ threshold: authMaxFailures, lockoutMs: authLockoutMs });
  const verboseLog = process.env.WORKHUB_LOG === '1';

  // readiness extra (liveness = /saude na app)
  router.get('/ready', (req, res) => {
    try { database.prepare('SELECT 1').get(); sendJson(res, 200, { status: 'ready' }); }
    catch { sendJson(res, 503, { status: 'not_ready' }); }
  });

  const server = http.createServer(async (req, res) => {
    const requestId = (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()) || randomUUID();
    const started = Date.now();
    res.setHeader('X-Request-Id', requestId);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    res.setHeader('Cache-Control', 'no-store');
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Request-Id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }

    if (verboseLog) {
      res.on('finish', () => {
        process.stdout.write(JSON.stringify({
          tipo: 'http', requestId, metodo: req.method, caminho: req.url,
          status: res.statusCode, ms: Date.now() - started,
        }) + '\n');
      });
    }

    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const ip = req.socket.remoteAddress ?? 'unknown';

    // anti-brute-force: se o IP está em lockout por excesso de falhas de auth, barra (com tempo de reset)
    if (authCfg.required && authFail.isLocked(ip)) {
      const info = authFail.lockoutInfo(ip);
      res.setHeader('Retry-After', String(info.retryAfterSeconds));
      sendJson(res, 429, { erro: { codigo: 'AUTH_LOCKOUT', mensagem: 'Muitas tentativas de acesso. Bloqueado temporariamente.', retryAfterSeconds: info.retryAfterSeconds, requestId } });
      return;
    }

    // anti-DDoS: rate limit por IP em TODAS as rotas (não só escrita), com tempo de reset
    if (rateLimited) {
      const v = rateLimited.check(ip);
      res.setHeader('X-RateLimit-Limit', String(v.limit));
      res.setHeader('X-RateLimit-Remaining', String(v.remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(v.resetAt / 1000)));
      if (!v.allowed) {
        res.setHeader('Retry-After', String(v.retryAfterSeconds));
        sendJson(res, 429, { erro: { codigo: 'RATE_LIMIT', mensagem: 'Muitas requisições. Tente novamente após o reset.', retryAfterSeconds: v.retryAfterSeconds, resetAt: v.resetAt, requestId } });
        return;
      }
    }

    // contabiliza falhas de autenticação (credencial apresentada mas inválida) para anti-brute-force
    const hadCred = typeof req.headers.authorization === 'string' && req.headers.authorization.trim() !== '';
    if (authCfg.required && hadCred) {
      res.on('finish', () => {
        if (res.statusCode === 401) authFail.recordFailure(ip);
        else if (res.statusCode < 400) authFail.recordSuccess(ip);
      });
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      const { handler, params, pathMatched } = router.match(req.method ?? 'GET', pathname);
      if (!handler) {
        if (pathMatched) sendJson(res, 405, { erro: { codigo: 'METODO_NAO_PERMITIDO', mensagem: `Método ${req.method} não permitido nesta rota.`, requestId } });
        else sendJson(res, 404, { erro: { codigo: 'ROTA_NAO_ENCONTRADA', mensagem: `Rota ${req.method} ${pathname} não encontrada.`, requestId } });
        return;
      }
      await handler(req, res, { params, query: url.searchParams, requestId });
    } catch (e) {
      if (e instanceof ApiError) {
        sendJson(res, e.status, { erro: { codigo: e.codigo, mensagem: e.mensagem, ...(e.detalhes !== undefined ? { detalhes: e.detalhes } : {}), requestId } });
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('UNIQUE constraint failed')) { sendJson(res, 409, { erro: { codigo: 'DUPLICADO', mensagem: 'Registro duplicado.', detalhes: msg, requestId } }); return; }
      if (msg.includes('FOREIGN KEY constraint failed')) { sendJson(res, 400, { erro: { codigo: 'REFERENCIA_INVALIDA', mensagem: 'Referência a registro inexistente.', detalhes: msg, requestId } }); return; }
      if (msg.includes('SQLITE_BUSY')) { sendJson(res, 503, { erro: { codigo: 'CONCORRENCIA', mensagem: 'Banco ocupado; tente novamente.', requestId } }); return; }
      console.error('[workhub] erro interno:', e);
      sendJson(res, 500, { erro: { codigo: 'ERRO_INTERNO', mensagem: msg, requestId } });
    }
  });

  return {
    server,
    db: database,
    listen(port = 0, host = '0.0.0.0') { return new Promise((resolve) => server.listen(port, host, () => resolve(server.address()))); },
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
    console.log(`Auth: ${process.env.WORKHUB_AUTH_REQUIRED === '1' ? 'ATIVA' : 'desativada'}`);
    console.log(`Rate limit (anti-DDoS): ${Number(process.env.WORKHUB_RATE_LIMIT_PER_MINUTE ?? 0) || 'off'}/min; auth lockout ${Number(process.env.WORKHUB_AUTH_MAX_FAILURES ?? 10)} falhas`);
    console.log('Liveness: GET /saude | Readiness: GET /ready | OpenAPI: GET /openapi.json');
  });

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.log(`[workhub] ${signal} recebido; encerrando...`);
    try { await app.close(); } catch { /* noop */ }
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
