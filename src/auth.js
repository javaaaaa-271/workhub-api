// Autenticação + autorização OPCIONAL (retrocompatível).
//
// Por padrão NÃO exige auth (comportamento original preservado).
// Ative com `WORKHUB_AUTH_REQUIRED=1`. Então:
//   - Rotas administrativas (cadastro/edição de unidades e salas, marcar REALIZADA, listar tudo,
//     consultar auditoria) exigem `Authorization: Bearer $WORKHUB_ADMIN_TOKEN`.
//   - Rotas de reserva exigem `Authorization: Bearer <tokenDoCliente>`; o cliente só age sobre
//     as PRÓPRIAS reservas (`clienteId` é forçado/verificado pelo token). Admin pode tudo.
//
// Token de cliente é gerado no cadastro (`POST /clientes` → `token`), guardado no banco.
// Nunca é logado nem exposto depois. Sem auth ativa, ignora tudo.

import { ApiError } from './http.js';

export function authConfig(env = process.env) {
  return {
    required: env.WORKHUB_AUTH_REQUIRED === '1' || env.WORKHUB_AUTH_REQUIRED === 'true',
    adminToken: env.WORKHUB_ADMIN_TOKEN ?? null,
  };
}

function extractBearer(req) {
  const h = req.headers['authorization'];
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

// Identifica o chamador. Retorna { papel, clienteId, token } ou null.
export function identify(req, db, cfg) {
  const token = extractBearer(req);
  if (!token) return null;
  if (cfg.adminToken && token === cfg.adminToken) return { papel: 'admin', clienteId: null, token: null };
  try {
    const row = db.prepare('SELECT id FROM clientes WHERE token = ?').get(token);
    if (row) return { papel: 'cliente', clienteId: Number(row.id), token };
  } catch { /* tabela/coluna pode não existir; trata como não autenticado */ }
  return null;
}

export function requireAdmin(auth, cfg) {
  if (!cfg.required) return;
  if (!auth || auth.papel !== 'admin') throw new ApiError(401, 'NAO_AUTENTICADO', 'Requer token de administrador (Bearer).');
}

// Retorna o clienteId efetivo. Se auth ativa e chamador é cliente, força/valida ownership.
export function effectiveClienteId(auth, cfg, clienteIdInformado, { forCreate = false } = {}) {
  if (!cfg.required) return clienteIdInformado;
  if (!auth) throw new ApiError(401, 'NAO_AUTENTICADO', 'Requer autenticação (Bearer).');
  if (auth.papel === 'admin') return clienteIdInformado;
  // cliente
  if (forCreate) return auth.clienteId; // ignora clienteId informado; usa o do token
  if (clienteIdInformado !== undefined && Number(clienteIdInformado) !== auth.clienteId) {
    throw new ApiError(403, 'PROIBIDO', 'Você só pode acessar suas próprias reservas.');
  }
  return auth.clienteId;
}
