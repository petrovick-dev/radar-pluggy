# Referências — Agendamento de Ativos e Transações de Investimento

## Implementações de Referência no Repositório

### Entidade com máquina de estados e guarda de campos
- **Localização:** `src/entities/pluggy-webhook-event.ts`
- **Relevância:** Modelo de entidade forte com vocabulário fechado exportado, `create()`, `reconstitute()`, `assertNoUnexpectedFields` e métodos de comportamento.

### Coordenação por lease e drenagem de webhook
- **Localização:** `src/infra/worker/pluggy-item-ingestion.ts`, `src/adapters/repositories/pluggy-item-ingestion-lease.rep.ts`, `src/infra/worker/webhook-drainer.ts`
- **Relevância:** Padrão de aquisição/renovação/liberação de lease de item (`acquireLeaseWithHeartbeat`), `LeaseGuard` e retomada da fila de webhooks.

### Repositório com claim atômico em MySQL
- **Localização:** `src/adapters/repositories/pluggy-webhook-event.rep.ts`
- **Relevância:** Padrão de `findOrCreate` idempotente e `UPDATE ... WHERE` condicional.

### Estado local de item e consentimento + auditoria bruta
- **Localização:** `src/adapters/repositories/pluggy-item-observation.rep.ts`, `src/adapters/repositories/pluggy-consent.rep.ts`, `src/adapters/gateways/default-gateway.impl.ts`, `openspec/changes/pluggy-complete-data-capture/specs/pluggy-raw-payload-audit/spec.md`
- **Relevância:** Leitura local de expiração/revogação/indisponibilidade, nível de isolamento `READ COMMITTED` das transações e contrato de auditoria `raw`.

### Paginação de investimentos e transações de investimento
- **Localização:** `src/adapters/gateways/pluggy-investments.gateway.ts`, `src/adapters/gateways/pluggy-investment-transactions.gateway.ts`, `src/adapters/repositories/pluggy-investment-transaction.rep.ts`, `src/adapters/repositories/pluggy-investment-transaction-raw.rep.ts`, `src/adapters/repositories/pluggy-credential-item.rep.ts`
- **Relevância:** Gateways de borda já validados com conversão `Decimal`, paginação página a página via `AsyncGenerator` e `findOrCreate` sobre `(item_id, investment_id, transaction_id)`.

### Workers, CallContext, Erros SDK e Bootstrap
- **Localização:** `src/infra/tools/call-context.ts`, `src/adapters/gateways/pluggy-client.gateway.ts`, `src/infra/config/config.ts`, `src/infra/bootstrap/register.ts`, `src/index.ts`
- **Relevância:** `runWithCallContext` para `radar_pluggy_calls`, extração de `pluggyCode`/`status` em `pluggySdkError`, leitura segura de config e desligamento gracioso em `SIGTERM`/`SIGINT`.

### Migrations de vocabulário e testes de contrato
- **Localização:** `src/infra/db/migrations/20261117230000-comentar-colunas-de-lista-radar-pluggy.cjs`, `tests/infra/db/migrations/comentar-colunas-de-lista.test.ts`, `tests/infra/db/models/pluggy-webhook-event-model.contract.test.ts`, `tests/adapters/repositories/pluggy-item-ingestion-lease.rep.test.ts`, `tests/infra/bootstrap/register.test.ts`
- **Relevância:** Garantia de reversibilidade (`down`), `comment` em colunas de lista batendo com constantes exportadas, testes concorrentes em MySQL e resolução completa do container Awilix.

## Documentação Externa (Pluggy & MySQL)
- Rate limits técnicos (360 req/min/IP em `GET /investments` e `GET /investments/{id}/transactions`): `https://docs.pluggy.ai/en/reference/rate-limits`
- Listagem de investimentos por item (`GET /investments?itemId=...`) e transações por ativo (`GET /investments/{id}/transactions`)
- MySQL 8.4 Locking Reads (`SELECT ... FOR UPDATE`), Date/Time (`NOW()` por statement) e `ORDER BY` optimization: `https://dev.mysql.com/doc/refman/8.4/en/`
- `ADR-radar-pluggy-open-finance-consumo-sincronizacao.md` (seções 1, 5, 13, 26.3, 40)
