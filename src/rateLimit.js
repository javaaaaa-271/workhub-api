// Proteção anti-DDoS / anti-brute-force (sem dependências).
//
//  - RateLimiter: janela fixa por chave com TEMPO DE RESET (resetAt). Contador zera quando a
//    janela expira. Retorna remaining + retryAfter. Chave típica = IP (ou IP+rota).
//  - AuthFailureLimiter: conta tentativas de autenticação FALHAS (inválidas) por IP; após `threshold`
//    falhas, BLOQUEIA (lockout) por `lockoutMs` — "não conseguir entrar/tentar varias vezes". Reset
//    automático no fim da janela + reset da contagem ao autenticar com sucesso.
//
// Estes são limites de aplicação. Em produção, combine com proxy reverso/CDN/WAF (defesa em camadas).

export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = Math.max(1, Number(limit) || 1);
    this.windowMs = Math.max(1, Number(windowMs) || 60_000);
    this.now = now;
    this.buckets = new Map(); // key -> { count, resetAt }
  }

  check(key) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t >= b.resetAt) {
      b = { count: 0, resetAt: t + this.windowMs };
      this.buckets.set(key, b);
    }
    b.count += 1;
    const allowed = b.count <= this.limit;
    const retryAfterMs = Math.max(0, b.resetAt - t);
    return {
      allowed,
      limit: this.limit,
      count: b.count,
      remaining: Math.max(0, this.limit - b.count),
      resetAt: b.resetAt,            // epoch ms — quando o contador reseta
      retryAfterMs,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  // Limpeza oportunista de chaves expiradas (evita crescer indefinidamente).
  sweep() {
    const t = this.now();
    for (const [k, b] of this.buckets) if (t >= b.resetAt) this.buckets.delete(k);
  }

  reset(key) { this.buckets.delete(key); }
}

export class AuthFailureLimiter {
  constructor({ threshold = 10, lockoutMs = 15 * 60_000, now = () => Date.now() }) {
    this.threshold = Math.max(1, Number(threshold) || 10);
    this.lockoutMs = Math.max(1, Number(lockoutMs) || lockoutMs);
    this.now = now;
    this.fails = new Map(); // key -> { count, lockedUntil, resetAt }
  }

  _rec(key) {
    const t = this.now();
    let r = this.fails.get(key);
    if (!r) { r = { count: 0, lockedUntil: 0, resetAt: t + this.lockoutMs }; this.fails.set(key, r); return r; }
    // se nem lockout nem contagem expiraram, mantém; senão reseta
    if (t >= r.lockedUntil && t >= r.resetAt) { r.count = 0; r.resetAt = t + this.lockoutMs; }
    return r;
  }

  isLocked(key) {
    const t = this.now();
    const r = this.fails.get(key);
    if (!r) return false;
    if (r.lockedUntil > t) return true;
    // lockout expirou -> reseta
    if (r.lockedUntil && r.lockedUntil <= t) { this.fails.delete(key); }
    return false;
  }

  lockoutInfo(key) {
    const t = this.now();
    const r = this.fails.get(key);
    if (!r || r.lockedUntil <= t) return { locked: false, retryAfterMs: 0, retryAfterSeconds: 0 };
    const retryAfterMs = Math.max(0, r.lockedUntil - t);
    return { locked: true, retryAfterMs, retryAfterSeconds: Math.ceil(retryAfterMs / 1000), resetAt: r.lockedUntil };
  }

  recordFailure(key) {
    const t = this.now();
    const r = this._rec(key);
    r.count += 1;
    r.resetAt = t + this.lockoutMs;
    if (r.count >= this.threshold) r.lockedUntil = t + this.lockoutMs; // bloqueia por lockoutMs (reset)
    return this.lockoutInfo(key);
  }

  recordSuccess(key) { this.fails.delete(key); }

  reset(key) { this.fails.delete(key); }
}
