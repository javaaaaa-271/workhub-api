# WorkHub API — Reservas de salas de reunião

API REST para a WorkHub controlar reservas de salas de reunião em unidades de coworking,
substituindo o controle por planilhas. **Sem dependências externas.**

## Linguagem e arquitetura

- **Node.js 24** (JavaScript, módulos ESM, `node:http` nativo — nenhum `npm install` necessário).
- **SQLite** embutido via `node:sqlite` (`DatabaseSync`), arquivo local (`workhub.db`) ou `:memory:`.
- **npm não é necessário** (neste ambiente o `npm` está bloqueado por política; roda-se direto com `node`).

### Como funciona

```
Cliente HTTP ──▶ node:http server (src/server.js)
                   └─ Router (src/http.js)
                        └─ camada de rotas (src/app.js) — validação (src/validate.js)
                             └─ camada de dados (src/db.js) — transações SQLite
```

### Consistência e concorrência (o ponto crítico)

A regra "não poderá confirmar duas reservas incompatíveis" é garantida **no banco**, não só no código:

1. **Transação atômica `BEGIN IMMEDIATE`** — a verificação de conflito e o `INSERT` ocorrem na
   **mesma transação**, após adquirir o **lock de escrita**. O segundo usuário que chega espera
   (`busy_timeout=5000`) e, ao obter o lock, **relê o estado já commitado** e vê a reserva do
   primeiro → recebe `409 CONFLITO_HORARIO`. Nunca duas incompatíveis confirmadas.
2. **SQLite só permite um escritor por vez** (`journal_mode=WAL` permite leitores concorrentes);
   como o handler roda código síncrono serializado no event loop, check+insert não intercala.
3. **Rechecagem dentro do lock** — cliente existe, sala existe, sala `DISPONIVEL`, `participantes`
   ≤ `capacidade`, horário válido e conflito são verificados **após** obter o lock.
4. **Filtro de conflito**: reserva ativa (`situacao <> 'CANCELADA'`) sobrepõe se
   `inicio < fim_existente AND fim > inicio_existente`. Encontros contíguos (`fim == inicio`) são
   permitidos. **Canceladas não bloqueiam.** `CHECK (fim > inicio)` no schema como rede de segurança.
5. **Idempotência** — `Idempotency-Key` (header) ou `chaveIdempotencia` (campo): coluna `UNIQUE`,
   verificada **dentro da mesma transação**; repetição (inclusive concorrente) devolve a **mesma
   reserva** (`200`, header `Idempotency-Replayed: true`) sem duplicar. Sem chave, uma requisição
   idêntica repetida num mesmo horário também não gera duas: a segunda cai em `CONFLITO_HORARIO`.
6. `PRAGMA foreign_keys=ON`, `ON DELETE RESTRICT`, `CHECK`s no schema.

## Como rodar

```powershell
node src/server.js                 # escuta em http://localhost:3000, banco ./workhub.db
```

Variáveis de ambiente: `PORT`, `HOST`, `WORKHUB_DB` (caminho do arquivo; `:memory:` para volátil).

## Testes de sobrevivência — 4 rodadas

```powershell
node tests/survival.mjs           # ou `npm test` onde o npm funcionar
```

`tests/survival.mjs` roda **4 rodadas independentes**; cada rodada sobe um servidor novo
(banco em memória, porta efêmera, HTTP real) e executa **96 verificações**:
cadastros, validações, situação da sala, conflito de horário, cancelamento, estado REALIZADA,
**idempotência**, **concorrência real** (N requisições simultâneas na mesma sala; verifica que
nenhum par confirmado se sobrepõe e que o banco fica consistente), listagens, salas disponíveis,
relatório por sala e robustez. Resultado esperado: `TOTAL: 384/384 OK, 0 falha(s)`.
Sai com código 1 se houver falha.

## Modelo de dados

- **unidades**: `id`, `nome`, `endereco`, `criadoEm`. Uma unidade tem várias salas.
- **salas**: `id`, `unidadeId`, `nome`, `capacidade`, `situacao`, `criadoEm`, `atualizadoEm`.
  `situacao` ∈ `DISPONIVEL` | `INDISPONIVEL`. Uma sala pertence a **uma** unidade.
- **clientes**: `id`, `nome`, `email` (único), `telefone`, `documento`, `criadoEm`.
  Cliente cadastrado antes de reservar; pode ter várias reservas.
- **reservas**: `id`, `clienteId`, `salaId`, `inicio`, `fim`, `participantes`, `situacao`,
  `chaveIdempotencia`, `criadoEm`, `atualizadoEm`. `situacao` ∈ `AGENDADA` | `REALIZADA` | `CANCELADA`.
  Horários ISO 8601; guardados normalizados em **UTC** (`YYYY-MM-DDTHH:mm:ss.sssZ`).
  Sem fuso explícito no input, assume UTC. `fim` sempre > `inicio`.

## Endpoints

Base: `http://localhost:3000`. Corpo JSON. Erros: `{ "erro": { "codigo", "mensagem", "detalhes"? } }`.

### Unidades
| Método | Rota | Descrição |
|---|---|---|
| POST | `/unidades` | cadastrar unidade — `{ nome, endereco? }` |
| GET | `/unidades` | listar unidades |
| GET | `/unidades/:id` | consultar unidade |
| GET | `/unidades/:id/salas` | listar salas da unidade |

### Salas
| Método | Rota | Descrição |
|---|---|---|
| POST | `/salas` | cadastrar sala — `{ unidadeId, nome, capacidade, situacao? }` |
| GET | `/salas` | listar salas (`?unidadeId=`) |
| GET | `/salas/:id` | consultar sala |
| PUT | `/salas/:id` | atualizar `nome`/`capacidade`/`situacao` |
| PUT | `/salas/:id/situacao` | `{ situacao: DISPONIVEL \| INDISPONIVEL }` (temporariamente indisponível) |
| GET | `/salas/disponiveis` | **salas disponíveis no intervalo** — `?de=&ate=&capacidadeMinima=&unidadeId=` |

### Clientes
| Método | Rota | Descrição |
|---|---|---|
| POST | `/clientes` | cadastrar cliente — `{ nome, email?, telefone?, documento? }` |
| GET | `/clientes/:id` | consultar cliente |
| GET | `/clientes/:id/reservas` | **reservas do cliente** (`?de=&ate=&situacao=`) |

### Reservas
| Método | Rota | Descrição |
|---|---|---|
| POST | `/reservas` | **realizar reserva** — `{ clienteId, salaId, inicio, fim, participantes }`, header opcional `Idempotency-Key` |
| GET | `/reservas/:id` | **consultar reserva** |
| POST | `/reservas/:id/cancelar` | **cancelar reserva** → `CANCELADA` (idempotente; cancelada não bloqueia novos agendamentos) |
| POST | `/reservas/:id/realizar` | marcar como `REALIZADA` (a partir de `AGENDADA`) |
| GET | `/salas/:id/reservas` | **reservas da sala em um período** — `?de=&ate=&situacao=` (sobreposição) |

### Relatório
| Método | Rota | Descrição |
|---|---|---|
| GET | `/relatorios/salas/reservas` | **por sala, quantidade de reservas no período** — `?de=&ate=&unidadeId=` |

**Critério do relatório:** uma reserva conta no período `[de, ate)` se **sobrepõe** a ele
(`inicio < ate AND fim > de`); `quantidadeReservas` = total **excluindo CANCELADA**;
`quantidadeRealizadas` = status `REALIZADA`; `porSituacao` = `{AGENDADA, REALIZADA, CANCELADA}`;
salas sem reservas aparecem com zero; `totais` agregado. (rota alias `/relatorios/reservas-por-sala`)

## Regras de criação de reserva (`POST /reservas`)

Reserva só é criada se:
1. **cliente existir** (`400 CLIENTE_INEXISTENTE`);
2. **sala existir** (`400 SALA_INEXISTENTE`);
3. **sala estiver disponível** (`409 SALA_INDISPONIVEL`);
4. **horário final posterior ao inicial** (`400`); horários ISO 8601 válidos;
5. **participantes ≤ capacidade** (`409 CAPACIDADE_EXCEDIDA`); inteiro ≥ 1;
6. **não existir outra reserva ativa na mesma sala conflitando** (`409 CONFLITO_HORARIO`);
   canceladas ignoradas; contíguos permitidos; verificado **atomicamente**.

Situações: `AGENDADA`, `REALIZADA`, `CANCELADA`. **Cancelada não impede novos agendamentos.**
**Mesma requisição não gera duas reservas** (idempotência + conflito + lock transacional).
**Sob mesmo horário, "dois usuários ao mesmo tempo" → no máximo uma reserva confirmada.**

## Exemplo rápido (PowerShell)

```powershell
$b='http://localhost:3000'
$u = Invoke-RestMethod $b/unidades -Method POST -ContentType application/json -Body '{"nome":"Matriz"}'
$s = Invoke-RestMethod $b/salas -Method POST -ContentType application/json -Body "{`"unidadeId`":$($u.id),`"nome`":`"Sala 1`",`"capacidade`":10}"
$c = Invoke-RestMethod $b/clientes -Method POST -ContentType application/json -Body '{"nome":"Fulano"}'
$body = @{ clienteId=$c.id; salaId=$s.id; inicio='2027-01-10T09:00:00Z'; fim='2027-01-10T10:00:00Z'; participantes=2 } | ConvertTo-Json
$r = Invoke-RestMethod $b/reservas -Method POST -ContentType application/json -Body $body -Headers @{ 'Idempotency-Key'='abc-123' }
Invoke-RestMethod "$b/reservas/$($r.id)"
Invoke-RestMethod "$b/salas/disponiveis?de=2027-01-10T09:00:00Z&ate=2027-01-10T10:00:00Z"
Invoke-RestMethod "$b/relatorios/salas/reservas?de=2027-01-01T00:00:00Z&ate=2027-02-01T00:00:00Z"
Invoke-RestMethod "$b/reservas/$($r.id)/cancelar" -Method POST
```

---

## Branch `melhorias-recomendadas` — melhorias aplicadas (sem tocar na `main`)

Esta branch parte da `main` intacta e **adiciona** melhorias recomendadas. `main` permanece como está.

### O que foi implementado aqui

| Melhoria | Onde | Por que vale |
|---|---|---|
| **Autenticação + autorização (opcional, retrocompatível)** | `src/auth.js`, `src/app.js` | Por padrão **nada muda**. Com `WORKHUB_AUTH_REQUIRED=1` + `WORKHUB_ADMIN_TOKEN`, rotas admin exigem token de admin; reservas exigem token de cliente; **cliente só age sobre as próprias reservas** (`clienteId` forçado/verificado); token de cliente gerado no cadastro e **nunca exposto em leituras**; só admin marca REALIZADA e vê relatório global. |
| **Concorrência cross-process testada** | `tests/concurrency-cross-process.mjs` | 2 processos, 1 banco SQLite, N simultâneas → **no máximo 1 confirmada**. `busy_timeout` reordenado + retry no `PRAGMA journal_mode` + `CREATE TABLE IF NOT EXISTS` com retry (evita corrida de criação de schema em DB novo). |
| **Retry `SQLITE_BUSY` + backoff** | `src/db.js` `transaction()` | `BEGIN IMMEDIATE` + `busy_timeout` + retry síncrono (`Atomics.wait`) antes de `503`. Menos erros transitórios sob contenção. |
| **Idempotência por cliente + validação de payload** | `src/db.js` schema v2 | `UNIQUE(clienteId, chaveIdempotencia)` (não mais global); `payloadHash`; **mesma chave + payload diferente → 422 `IDEMPOTENCY_KEY_REUSE`**; replay devolve a mesma reserva. |
| **Auditoria / histórico** | `reserva_eventos` + `GET /reservas/:id/eventos` | Registra `CRIADA`/`CANCELADA`/`REALIZADA` (+ `ator`, snapshot JSON, timestamp) na **mesma transação**. Rastreabilidade (motivação do pedido). |
| **Cabeçalhos de segurança + CORS opcional** | `src/server.js` | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`, `Content-Security-Policy`, `Cache-Control: no-store`; `OPTIONS` preflight; `WORKHUB_CORS_ORIGIN`. |
| **OpenAPI** | `GET /openapi.json` | Contrato máquina-legível (resumo). |
| **CI no GitHub Actions** | `.github/workflows/ci.yml` | Roda survival (4 rodadas) + cross-process + extras em cada push/PR. "Funciona" vira verificável. |
| **Reprodutibilidade** | `.gitattributes`, `.nvmrc`, `.gitignore` | `eol=lf`, Node 24 fixado, sem `.db`/`node_modules`. |
| **Regra de conflito explícita** | comentário + código | `situacao <> 'CANCELADA'` + sobreposição `[inicio,fim)`; contíguos ok; só `CANCELADA` libera. |
| **Migração v1→v2 automática** | `migrateLegacySchema()` + `tests/migration-v1-v2.mjs` | `openDatabase` detecta schema antigo e migra (rebuild de `reservas`, `ADD COLUMN`, eventos), idempotente, sem perder dados; `foreign_key_check` limpo. |
| **Rate limiting opcional** | `src/server.js` | token bucket por IP em rotas de escrita; `WORKHUB_RATE_LIMIT_PER_MINUTE` (0=off); `429` + `Retry-After`. |
| **Graceful shutdown** | `src/server.js` | `SIGTERM`/`SIGINT` drenam conexões e fecham o banco. |
| **Readiness + liveness** | `/ready`, `/saude` | `/ready` faz `SELECT 1` no banco; `/saude` liveness. |
| **Correlação + logging estruturado** | `src/server.js` | `X-Request-Id` (eco/gerado, incluído nos erros); `WORKHUB_LOG=1` loga JSON por request. |
| **Anti-DDoS robusto** | `src/rateLimit.js` + `src/server.js` | `RateLimiter` janela fixa **com tempo de reset** por IP em **todas** as rotas (não só escrita): `429` + `Retry-After` + `X-RateLimit-Limit/Remaining/Reset`; `WORKHUB_RATE_LIMIT_PER_MINUTE`, `WORKHUB_RATE_LIMIT_WINDOW_MS`. |
| **Anti-brute-force ("não conseguir entrar / tentar várias vezes")** | `AuthFailureLimiter` | conta **falhas de autenticação** por IP; após `WORKHUB_AUTH_MAX_FAILURES` (10) **bloqueia `WORKHUB_AUTH_LOCKOUT_MS`** (15 min) com `429 AUTH_LOCKOUT` + `Retry-After`; **reset no tempo** e reset ao autenticar com sucesso. Só conta quando credencial é apresentada e inválida. |

### Schema v2 (atenção)

Idempotência mudou de `UNIQUE(chaveIdempotencia)` global para `UNIQUE(clienteId, chaveIdempotencia)`, e há tabela `reserva_eventos`. **Migração v1→v2 agora é automática e idempotente** ao abrir o banco (`migrateLegacySchema`); ver `tests/migration-v1-v2.mjs`. Recomendado backup antes.

### Rodar os testes desta branch

```powershell
node tests/survival.mjs                  # 4 rodadas, 384/384
node tests/concurrency-cross-process.mjs # 2 processos, 1 banco
node tests/extras-branch.mjs             # auth, auditoria, idempotência, segurança, OpenAPI
node tests/migration-v1-v2.mjs           # migração v1 -> v2
node tests/stress-complete.mjs           # TODOS os tipos de stress + anti-DDoS + tempo de reset
```

### Autenticação (opt-in)

```powershell
$env:WORKHUB_AUTH_REQUIRED='1'
$env:WORKHUB_ADMIN_TOKEN='um-segredo-forte'
node src/server.js
```
- Admin: `Authorization: Bearer <WORKHUB_ADMIN_TOKEN>`.
- Cliente: `Authorization: Bearer <token>` (token retornado uma vez em `POST /clientes`).
