// Validação de entrada. Mensagens de erro em português.

import { ApiError } from './http.js';

export const SITUACOES_RESERVA = ['AGENDADA', 'REALIZADA', 'CANCELADA'];
export const SITUACOES_SALA = ['DISPONIVEL', 'INDISPONIVEL'];

export function falhaValidacao(mensagem, detalhes) {
  throw new ApiError(400, 'VALIDACAO', mensagem, detalhes);
}

export function textoObrigatorio(valor, campo, { max = 500 } = {}) {
  if (typeof valor !== 'string' || valor.trim() === '') {
    falhaValidacao(`Campo "${campo}" é obrigatório e deve ser um texto não vazio.`, { campo });
  }
  const v = valor.trim();
  if (v.length > max) {
    falhaValidacao(`Campo "${campo}" excede ${max} caracteres.`, { campo });
  }
  return v;
}

export function textoOpcional(valor, campo, { max = 500 } = {}) {
  if (valor === undefined || valor === null || valor === '') return null;
  if (typeof valor !== 'string') falhaValidacao(`Campo "${campo}" deve ser um texto.`, { campo });
  const v = valor.trim();
  if (v.length > max) falhaValidacao(`Campo "${campo}" excede ${max} caracteres.`, { campo });
  return v === '' ? null : v;
}

export function inteiro(valor, campo, { min = null, max = null } = {}) {
  if (typeof valor !== 'number' || !Number.isInteger(valor)) {
    falhaValidacao(`Campo "${campo}" deve ser um número inteiro.`, { campo, recebido: valor });
  }
  if (min !== null && valor < min) falhaValidacao(`Campo "${campo}" deve ser >= ${min}.`, { campo });
  if (max !== null && valor > max) falhaValidacao(`Campo "${campo}" deve ser <= ${max}.`, { campo });
  return valor;
}

export function idPositivo(valor, campo) {
  const n = typeof valor === 'string' && /^\d+$/.test(valor) ? Number(valor) : valor;
  return inteiro(n, campo, { min: 1 });
}

export function situacaoSala(valor, campo = 'situacao') {
  if (valor === undefined || valor === null) return 'DISPONIVEL';
  const v = String(valor).trim().toUpperCase();
  if (!SITUACOES_SALA.includes(v)) {
    falhaValidacao(`Campo "${campo}" inválido. Use um de: ${SITUACOES_SALA.join(', ')}.`, { campo, recebido: valor });
  }
  return v;
}

// --- Horários ISO 8601 ----------------------------------------------------
//
// Aceita ISO 8601 com hora, ex.: 2026-12-03T09:00, 2026-12-03T09:00:00Z,
// 2026-12-03T09:00:00-03:00. Sem fuso explícito, assume UTC (não hora local).
// Sempre retorna a string normalizada em UTC no formato `...Z`, que compara
// corretamente como texto.

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function instanteISO(valor, campo) {
  if (typeof valor !== 'string' || valor.trim() === '') {
    falhaValidacao(`Campo "${campo}" é obrigatório e deve ser um horário ISO 8601.`, { campo });
  }
  const bruto = valor.trim();
  const m = ISO_RE.exec(bruto);
  if (!m) {
    falhaValidacao(
      `Campo "${campo}" inválido. Use ISO 8601, ex.: 2026-12-03T09:00:00Z ou 2026-12-03T09:00:00-03:00.`,
      { campo, recebido: valor },
    );
  }
  // Sem fuso explícito, trata como UTC (não como hora local do servidor).
  const temFuso = Boolean(m[8]);
  const normalizado = temFuso ? bruto.replace(' ', 'T') : `${bruto.replace(' ', 'T')}Z`;
  const data = new Date(normalizado);
  if (Number.isNaN(data.getTime())) {
    falhaValidacao(`Campo "${campo}" não representa uma data/hora válida.`, { campo, recebido: valor });
  }
  return data.toISOString(); // UTC `YYYY-MM-DDTHH:mm:ss.sssZ`
}

// Valida e normaliza um período [de, ate). `de` inclusivo, `ate` exclusivo na listagem;
// na checagem de conflito usamos inicio < ate AND fim > de (interseção de intervalos).
export function periodo(deValor, ateValor, { deCampo = 'de', ateCampo = 'ate' } = {}) {
  const de = instanteISO(deValor, deCampo);
  const ate = instanteISO(ateValor, ateCampo);
  if (Date.parse(ate) <= Date.parse(de)) {
    falhaValidacao(`Campo "${ateCampo}" deve ser posterior a "${deCampo}".`, { [deCampo]: de, [ateCampo]: ate });
  }
  return { de, ate };
}
