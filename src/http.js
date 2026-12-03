// Pequeno utilitário HTTP: erros de API padronizados e roteamento.
// Zero dependências — usa apenas o módulo nativo `node:http`.

export class ApiError extends Error {
  constructor(status, codigo, mensagem, detalhes) {
    super(mensagem);
    this.name = 'ApiError';
    this.status = status;
    this.codigo = codigo;
    this.mensagem = mensagem;
    this.detalhes = detalhes;
  }
}

export function erro(status, codigo, mensagem, detalhes) {
  throw new ApiError(status, codigo, mensagem, detalhes);
}

// --- Roteador -------------------------------------------------------------

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const segments = pattern.split('/').filter((s) => s.length > 0);
    this.routes.push({ method, segments, handler, pattern });
  }

  get(pattern, handler) { this.add('GET', pattern, handler); }
  post(pattern, handler) { this.add('POST', pattern, handler); }
  put(pattern, handler) { this.add('PUT', pattern, handler); }
  patch(pattern, handler) { this.add('PATCH', pattern, handler); }
  delete(pattern, handler) { this.add('DELETE', pattern, handler); }

  match(method, pathname) {
    const parts = pathname.split('/').filter((s) => s.length > 0);
    let pathMatched = false;
    for (const route of this.routes) {
      if (route.segments.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < route.segments.length; i++) {
        const seg = route.segments[i];
        const part = parts[i];
        if (seg.startsWith(':')) {
          params[seg.slice(1)] = decodeURIComponent(part);
        } else if (seg !== part) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      return { handler: route.handler, params };
    }
    return { handler: null, params: {}, pathMatched };
  }
}

// --- Leitura do corpo -----------------------------------------------------

const MAX_BODY = 1_000_000; // 1 MB

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new ApiError(413, 'CORPO_MUITO_GRANDE', 'Corpo da requisição excede 1 MB.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') {
        resolve({});
        return;
      }
      const contentType = (req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json') && !contentType.includes('+json')) {
        // Tolerante: tenta interpretar como JSON mesmo sem o header correto.
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new ApiError(400, 'JSON_INVALIDO', 'O corpo deve ser um objeto JSON.'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new ApiError(400, 'JSON_INVALIDO', 'Corpo da requisição não é um JSON válido.'));
      }
    });
    req.on('error', reject);
  });
}

// --- Resposta -------------------------------------------------------------

export function sendJson(res, status, payload, headers = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}
