# Plano de Implementação — Agendamento de Descoberta de Ativos e Transações de Investimento

## Objetivo

Viabilizar a leitura periódica de ativos (`GET /investments?itemId=...`) e de transações de investimento (`GET /investments/{investmentId}/transactions`) na Pluggy de forma simples, previsível e escalável para milhares de ativos, usando uma **tabela de controle fixa no MySQL** e **dois workers independentes com intervalo configurável** — mantendo intactos os fluxos existentes (webhook, cadastro e carga manual).

### Decisões de Engenharia Fechadas (após validação com Codex)
- **Etapa 1 — Descoberta de Ativos (`SCHEDULED_INVESTMENTS_SYNC`, por `item_id`)**:
  - Roda **na subida do servidor** e repete a cada `discoveryIntervalMs` (padrão 5 min = `300_000` ms), sem sobreposição.
  - Lê todos os `item_id` ativos (`inactive_at IS NULL`) em `radar_pluggy_credential_items`, com isolamento de erro por item.
  - Adquire o lease compartilhado `PluggyItemIngestionLeaseRep` por item (`acquireLeaseWithHeartbeat`); se ocupado por outro trigger, pula o item nesta rodada; checa `lease.guard.isLost()` antes de cada página e antes de persistir; ao liberar o lease, se houver eventos `PENDING` em `radar_pluggy_webhook_events` para o item, dispara drenagem em background.
  - Chama `GET /investments?itemId=...` página a página **fora** de transação de banco e **apenas alimenta `radar_pluggy_investment_transaction_schedules`** (`registerIfMissing`, `next_run_at = NOW(3) + 3 min`, atualização monotônica de `source_updated_at` quando presente). **Não** escreve em `radar_pluggy_positions` nem `radar_pluggy_position_snapshots` (fotografia fica exclusivamente com `SyncPluggyPosition`).
- **Etapa 2 — Transações de Investimento (`SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC`, por `investment_id`)**:
  - Roda a cada `transactionsIntervalMs` (padrão 1 min = `60_000` ms), pegando até `transactionsBatchSize` (padrão `10`) ativos elegíveis por ciclo, sem sobreposição e sem repetir o mesmo `scheduleId` dentro do mesmo lote (`excludeIds`).
  - **Tabela fixa sem `lease_until` e com `next_page`**: 1 linha por `(item_id, investment_id)` UNIQUE. `next_run_at` acumula agendamento e trava (`início + 3 min` no claim); `next_page` (`INTEGER UNSIGNED`, inicial `1`) permite retomar ativos longos da página exata onde pararam caso a execução exceda 3 min (`scheduleDelayMs`), sofra `429`/erro ou seja interrompida no `stop()`. Como a paginação v1 é por número de página (sem snapshot imutável), **apenas varreduras completas da página 1 até `totalPages` avançam `last_synced_at`**; quando `startPage > 1` chega à última página, reseta `next_page = 1` (estado `PENDING`, sem avançar `last_synced_at`) para que a rodada seguinte reconfirme desde a página 1 sem perder itens deslocados. Se `startPage > 1` falhar por `startPage > totalPages`, `PAGE_MISMATCH`, `4xx` ou página com `results.length === 0 && total > 0`, reseta `next_page = 1`, marca `FAILED` (`PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET`) e reagenda.
  - **Anti-starvation e índices no MySQL 8.4**:
    - Prioridade para nunca tentados (`state = 'PENDING' AND last_synced_at IS NULL AND next_run_at <= NOW(3)`) e fila geral (`state IN ('PENDING','RUNNING','DONE','FAILED') AND next_run_at <= NOW(3)`), usando 2 queries indexadas (sem `CASE WHEN` no `ORDER BY`) e reservando fatia para a fila normal quando houver demanda nas duas (aproveitando sobra se uma estiver vazia).
  - **Posse estrita e ordem de lock (`READ COMMITTED`)**:
    - Paginação HTTP ocorre **fora** de transação de banco.
    - Em cada transação curta de gravação de página e em `markDone`/`markFailed`: **1º** trava o vínculo ativo em `radar_pluggy_credential_items` (`FOR UPDATE`), **2º** trava a linha da agenda por PK (`SELECT ... FOR UPDATE`), e **3º** em instrução seguinte na mesma transação lê `NOW(3)` do MySQL validando `state = 'RUNNING'`, `next_run_at = :lockToken` e `next_run_at > NOW(3)`. Qualquer violação aborta com rollback (`PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST`).
  - **Insert-only para transações + `raw`**:
    - Grava em `radar_pluggy_investment_transactions` via `findOrCreate` **sem `update`** quando a transação já existe, e grava em `radar_pluggy_investment_transaction_raw` na mesma transação **somente quando `created === true`**. Elimina corrida de sobrescrita contra `LoadPluggyHistory` e preserva a atomicidade do par `(transação nova + raw)`.
  - **Vínculo inativo / credencial removida**:
    - Validado antes do `GET` e revalidado com lock na gravação/conclusão. Se ausente (`CASCADE`) ou `inactive_at IS NOT NULL`, transiciona as agendas do `item_id` para `INACTIVE` dentro de transação confirmando o estado do vínculo.
  - **Lista vazia (`startPage === 1 && page === 1 && total === 0 && results.length === 0`)**:
    - Consulta estado local (`radar_pluggy_consents` e `radar_pluggy_item_observations`) e existência prévia de transações em `radar_pluggy_investment_transactions` (zero chamadas extras à Pluggy):
      - Consentimento expirado/revogado ⇒ `FAILED` com erro explícito de reconexão (sem avançar `last_synced_at`, preservando `next_page`).
      - Fonte localmente indisponível ⇒ `FAILED` reagendado.
      - Já possui `last_synced_at` ou transações gravadas e estado local inconclusivo ⇒ `FAILED` (`PLUGGY_INVESTMENT_TRANSACTIONS_EMPTY_INCONCLUSIVE`) reagendado.
      - Estado local válido ou ativo sem histórico prévio e sem sinal de expiração/revogação ⇒ `DONE` (e `next_page = 1`).
  - **Falhas (`last_error`)**: marca `FAILED`, incrementa `attempts`, grava `errorType` normalizado com `pluggyCode`/`status` quando presente (ex.: `:429`), sem dado sensível, **preserva `next_page` atual** e agenda `next_run_at = failedAt + scheduleDelayMs`.
- **Configuração, Shutdown e Contratos**:
  - Controlado por `pluggy.investmentSync` em `config.json` / `CONFIG`, **desligado por padrão** (`enabled: false`).
  - `stop(): Promise<void>` idempotente no shutdown: cancela timers, sinaliza parada entre itens/ativos/páginas (sem marcar `DONE` nem incrementar `attempts`, deixando eventual lock em voo expirar naturalmente), e aguarda ciclo em voo antes de fechar `logWriter`.
  - Atualizar `arquitetura-camadas`, `fronteira-pluggy` e registrar exceção explícita em `pluggy-raw-payload-audit`.

```mermaid
flowchart LR
    ITEMS[("radar_pluggy_credential_items\ninactive_at IS NULL")]
    LEASE[("radar_pluggy_item_ingestion_leases")]
    W1["Worker 1 (boot + 5 min)\nSCHEDULED_INVESTMENTS_SYNC\nGET /investments?itemId=..."]
    SCHED[("radar_pluggy_investment_transaction_schedules\n1 linha por (item_id, investment_id)\nstate · next_run_at · last_synced_at")]
    W2["Worker 2 (1 min, batch=10)\nSCHEDULED_INVESTMENT_TRANSACTIONS_SYNC\nGET /investments/{id}/transactions"]
    TX[("radar_pluggy_investment_transactions\n(insert-only)")]
    RAW[("radar_pluggy_investment_transaction_raw\n(insert junto se created === true)")]

    ITEMS --> W1
    LEASE <-->|"acquire/release + redrena webhook"| W1
    W1 -->|"registerIfMissing\n(next_run_at = NOW + 3 min)"| SCHED
    SCHED -->|"claim CAS (2 queries indexadas)"| W2
    W2 -->|"lock vínculo + lock agenda + NOW(3)"| TX
    W2 --> RAW
    W2 -->|"DONE / FAILED / INACTIVE"| SCHED
```

---

## Tasks de Implementação

### Task 1 — Salvar Documentação da Spec (`agent-os/specs`)
Criar `agent-os/specs/2026-12-06-0648-agendamento-transacoes-investimento/` com `plan.md`, `shape.md`, `standards.md` e `references.md`.

### Task 2 — Entidades e Vocabulário Fechado (Entidade Primeiro)
- **[NEW] `src/entities/pluggy-investment-transaction-schedule.ts`**:
  - Constantes exportadas:
    - `INVESTMENT_TRANSACTION_SCHEDULE_STATES = ['PENDING', 'RUNNING', 'DONE', 'FAILED', 'INACTIVE'] as const`
    - `RUNNABLE_INVESTMENT_TRANSACTION_SCHEDULE_STATES = ['PENDING', 'RUNNING', 'DONE', 'FAILED'] as const`
  - Entidade forte com construtor privado, `create()` (guarda contra campos inesperados, validação obrigatória, inicializa `nextPage = 1` validando inteiro `>= 1`), `reconstitute()`, getters imutáveis (`getNextPage()`, etc.) e comportamento de domínio (`isEligibleAt`, `startExecution`, `advancePage`, `completeExecution`, `failExecution`, `deactivate`, `requireId`).
- **[MODIFY] `src/entities/pluggy-call.ts`**:
  - Adicionar `'SCHEDULED_INVESTMENTS_SYNC'` e `'SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC'` em `PLUGGY_CALL_TRIGGERS`.

### Task 3 — Migrations e Model Sequelize (`modelagem-de-dados`)
- **[NEW] `src/infra/db/migrations/20261206070000-criar-radar-pluggy-investment-transaction-schedules.cjs`**:
  - Tabela `radar_pluggy_investment_transaction_schedules`: `id` (`BIGINT.UNSIGNED`, PK auto), `item_id` (`STRING(36)`, NOT NULL), `investment_id` (`STRING(36)`, NOT NULL), `state` (`STRING(20)`, NOT NULL, `comment` listando `INVESTMENT_TRANSACTION_SCHEDULE_STATES` e todos os valores), `next_page` (`INTEGER.UNSIGNED`, NOT NULL), `next_run_at` (`DATE(3)`, NOT NULL), `last_synced_at` (`DATE(3)`, NULL), `source_updated_at` (`DATE(3)`, NULL), `attempts` (`INTEGER.UNSIGNED`, NOT NULL), `last_error` (`STRING(500)`, NULL), `created_at` (`DATE(3)`, NOT NULL), `updated_at` (`DATE(3)`, NOT NULL).
  - Índices:
    - `uq_radar_pluggy_inv_tx_schedules_item_investment` UNIQUE `['item_id', 'investment_id']`
    - `idx_radar_pluggy_inv_tx_schedules_priority_new` `['state', 'last_synced_at', 'next_run_at', 'id']`
    - `idx_radar_pluggy_inv_tx_schedules_due` `['next_run_at', 'id', 'state']`
  - `down`: remove os 3 índices na ordem inversa e faz `dropTable`.
- **[NEW] `src/infra/db/migrations/20261206070100-atualizar-comment-triggers-agendados-radar-pluggy.cjs`**:
  - Atualiza via `changeColumn` (sem editar `20261117230000`) o `comment` de `radar_pluggy_calls.trigger` e `radar_pluggy_item_ingestion_leases.trigger` para incluir `SCHEDULED_INVESTMENTS_SYNC` e `SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC`; `down` restaura exatamente o `comment` anterior.
- **[NEW] `src/infra/db/models/pluggy-investment-transaction-schedule-model.ts`** e **[MODIFY] `src/infra/db/models.ts`**.

### Task 4 — Repositórios
- **[NEW] `src/adapters/repositories/pluggy-investment-transaction-schedule.rep.ts`**:
  - `registerIfMissing({ itemId, investmentId, delayMs, sourceUpdatedAt })`: usa `NOW(3)` do MySQL / `findOrCreate` sobre `(item_id, investment_id)` com `next_run_at = NOW(3) + delayMs` e `next_page = 1`. Se já existir com `state = 'INACTIVE'` (para vínculo ativo protegido por `lockActiveByItemId`), **reativa** para `PENDING` (`next_page = 1`, `next_run_at = NOW(3) + delayMs`, `attempts = 0`, `last_error = NULL`); nos demais estados preserva `state`/`next_run_at` e atualiza `source_updated_at` monotonicamente apenas se maior que o atual.
  - `claimNextDue({ preferNew, lockDurationMs, excludeIds })`: 2 queries indexadas (`preferNew`: `state = 'PENDING' AND last_synced_at IS NULL AND next_run_at <= NOW(3) ORDER BY next_run_at ASC, id ASC LIMIT 1`; geral: `state IN ('PENDING','RUNNING','DONE','FAILED') AND next_run_at <= NOW(3) ORDER BY next_run_at ASC, id ASC LIMIT 1`) + `UPDATE` CAS (`WHERE id = :id AND state = :prevState AND next_run_at = :prevNextRunAt`) definindo `state = 'RUNNING'` e `next_run_at = DATE_ADD(NOW(3), INTERVAL ...)` (retornando o `next_run_at` exato gravado por aquela aquisição como `lockToken`). Se perder disputa (`0` afetadas), tenta próximo candidato em loop limitado.
  - `assertActiveLock(id, lockToken)`: dentro de transação ativa, trava por PK (`SELECT id, state, next_run_at FROM ... WHERE id = :id FOR UPDATE`) e em instrução seguinte consulta `NOW(3)` do MySQL confirmando `state = 'RUNNING'`, `next_run_at = lockToken` e `next_run_at > NOW(3)` — lança `PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST` se falhar.
  - `markPageCompleted(id, lockToken, nextPage)`: dentro de transação ativa, executa `lockActiveByItemId` + `assertActiveLock` e atualiza `next_page = nextPage, updated_at = NOW(3)` (chamado na mesma transação da gravação das transações da página `p` quando `p < totalPages`).
  - `markDone(id, lockToken, startedAt, resyncIntervalMs, advanceLastSyncedAt: boolean)`: dentro da transação da última página (ou após resposta vazia válida), executa `lockActiveByItemId` + `assertActiveLock` e atualiza `state = advanceLastSyncedAt ? 'DONE' : 'PENDING'`, `next_page = 1`, `last_synced_at = advanceLastSyncedAt ? NOW(3) : last_synced_at`, `attempts = 0`, `last_error = NULL`, `next_run_at = GREATEST(DATE_ADD(startedAt, ...), DATE_ADD(NOW(3), ...))`.
  - `markFailed(id, lockToken, retryDelayMs, errorSummary, resetPage = false)`: revalida via `assertActiveLock` dentro da transação antes do `UPDATE`, preservando `next_page` por padrão (e resetando para `1` apenas quando `resetPage = true`, caso de `startPage > totalPages`).
  - `markInactiveByItemId(itemId)`: executa dentro de transação após lock em `radar_pluggy_credential_items` confirmando que o vínculo continua ausente ou com `inactive_at IS NOT NULL`, atualizando `state = 'INACTIVE'`.
- **[MODIFY] `src/adapters/repositories/pluggy-credential-item.rep.ts`**:
  - `findAllActiveItemIds()`: retorna `item_id` com `inactive_at IS NULL`.
  - `lockActiveByItemId(itemId)`: `SELECT ... WHERE item_id = :itemId AND inactive_at IS NULL FOR UPDATE` para uso dentro das transações de escrita dos `*Impl` (retorna `boolean`).
- **[MODIFY] `src/adapters/repositories/pluggy-investment-transaction.rep.ts`**:
  - `insertIfMissing(input)`: `findOrCreate` sobre `(item_id, investment_id, transaction_id)` **sem** `row.update()` quando já existir, retornando `{ transaction, created }`.
  - `existsForInvestment(itemId, investmentId)`: consulta rápida para a regra de lista vazia.

### Task 5 — Caso de Uso 1: Descoberta Agendada de Ativos (`discover-pluggy-investment-schedule`)
- **[NEW] `src/interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.types.ts`**
- **[NEW] `src/interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.interactor.ts`**
- **[NEW] `src/adapters/gateways/pluggy-investment-schedule/discover-pluggy-investment-schedule.impl.ts`**
- Fluxo:
  - Itera `findAllActiveItemIds()` com isolamento de erro por item e suporte a `shouldStop?.()` + `LeaseGuard` do item.
  - Para cada item: lê `GET /investments?itemId=...` página a página (`PluggyInvestmentsGateway`) **fora** de transação de banco (checando `leaseGuard` e `shouldStop` antes de cada página).
  - Na transação curta do `saveDiscoveredInvestments`: **1º** `lockActiveByItemId(itemId)` (se inativo/removido, aborta sem cadastrar agendas), **2º** `registerIfMissing` para cada investimento com `initialScheduleDelayMs` (3 min) e `sourceUpdatedAt` monotônico. Não toca `radar_pluggy_positions` nem `radar_pluggy_position_snapshots`.

### Task 6 — Caso de Uso 2: Sincronização Agendada de Transações (`sync-pluggy-investment-transaction`)
- **[MODIFY] `src/adapters/gateways/pluggy-investment-transactions.gateway.ts`**: estender `fetchTransactionPages(investmentId, client, startPage = 1)` de forma retrocompatível (validando `startPage` inteiro `>= 1`, mantendo checagem de consistência de `totalPages` a partir da página inicial; `LoadPluggyHistoryImpl` segue iniciando em `1`).
- **[NEW] `src/interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.types.ts`**
- **[NEW] `src/interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.interactor.ts`**
- **[NEW] `src/adapters/gateways/pluggy-investment-transaction/sync-pluggy-investment-transaction.impl.ts`**
- Fluxo:
  - Respeita `batchSize` (10) dividindo fatia entre fila prioritária (`PENDING` + `last_synced_at IS NULL`) e fila normal, aproveitando sobra se uma estiver vazia, com `excludeIds` para não re-pegar o mesmo ativo no mesmo lote e checagem de `shouldStop?.()`.
  - Para cada ativo reivindicado (`claimNextDue`, trazendo `startPage = schedule.getNextPage()`):
    - Confere vínculo ativo + credencial; se inativo/removido, chama `markInactiveByItemId` (com lock revalidando ausência/inatividade) e encerra o ativo.
    - Busca `GET /investments/{investmentId}/transactions` a partir de `startPage` página a página **fora** de transação de banco, checando posse/lock (`checkOwnership`) e `shouldStop` antes de cada página.
    - Caso `startPage > 1` e ocorra `startPage > pageData.totalPages`, `PLUGGY_INVESTMENT_TRANSACTIONS_PAGE_MISMATCH`, erro HTTP `4xx` de paginação ou página vazia com `total > 0`: executa reset explícito com posse validada marcando `FAILED` (`PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET`, `resetPage = true`, `next_page = 1`).
    - Para cada página `p` com resultados, em transação curta: **1º** `lockActiveByItemId(itemId)` (se falhar, `markInactiveByItemId` e aborta), **2º** `assertActiveLock(scheduleId, lockToken)`, **3º** `insertIfMissing` em `pluggyInvestmentTransactionRep` + `pluggyInvestmentTransactionRawRep.save(...)` apenas quando `created === true`, **4º** se `p < pageData.totalPages` chama `markPageCompleted(scheduleId, lockToken, p + 1)` **na mesma transação**; se `p >= pageData.totalPages` conclui atomicamente com `markDone(..., advanceLastSyncedAt = (startPage === 1))` (`next_page = 1`).
    - Se `startPage === 1 && page === 1 && total === 0 && results.length === 0`: avalia estado local (`pluggyConsentRep` + `pluggyItemObservationRep` + `existsForInvestment`) e decide entre `DONE` (`next_page = 1`), `FAILED` com erro de reconexão, ou `FAILED` (`PLUGGY_INVESTMENT_TRANSACTIONS_EMPTY_INCONCLUSIVE`).
    - Se interrompido voluntariamente (`shouldStop()`), para antes da próxima página sem marcar `DONE` nem incrementar `attempts`, preservando `next_page` das páginas já salvas.
    - Na falha: formata `errorType` + `pluggyCode`/`status` quando disponível e chama `markFailed` preservando `next_page`.

### Task 7 — Configuração, Container, Workers e Bootstrap
- **[MODIFY] `src/infra/config/config.ts`** e **[MODIFY] `src/infra/config/config.example.json`**: adicionar `pluggy.investmentSync` (`enabled: false`, `discoveryIntervalMs: 300_000`, `transactionsIntervalMs: 60_000`, `transactionsBatchSize: 10`, `scheduleDelayMs: 180_000`), recusando valores inválidos.
- **[MODIFY] `src/infra/bootstrap/register.ts`**: registrar repositório, impls e interactors no container Awilix.
- **[MODIFY] `src/infra/worker/webhook-drainer.ts`** (ajuste cirúrgico na devolução por lease ocupado): quando `tryAcquire` retornar `undefined`, após `releaseToPending`, verificar se o lease do item já ficou livre nesse intervalo e disparar nova drenagem em background para fechar a corrida entre liberação do Worker 1 e `releaseToPending` do drainer.
- **[NEW] `src/infra/worker/scheduled-investment-sync.ts`**:
  - Worker 1 (Descoberta): executa **na subida** e repete a cada `discoveryIntervalMs` com `setTimeout` encadeado no `finally`. Para cada item, adquire `acquireLeaseWithHeartbeat` (`SCHEDULED_INVESTMENTS_SYNC`); se ocupado, pula o item; ao liberar no `finally`, verifica se existem eventos `PENDING` em `radar_pluggy_webhook_events` e dispara `drainInBackground(container, 'WEBHOOK', ...)` para destravar eventual webhook pendente.
  - Worker 2 (Transações): roda a cada `transactionsIntervalMs` com `setTimeout` encadeado no `finally`, em `runWithCallContext({ trigger: 'SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC' })`.
  - `stop(): Promise<void>` idempotente: cancela timers, ativa `stopping = true` (repassado via `shouldStop`), e aguarda as execuções em voo terminarem antes de retornar.
- **[MODIFY] `src/index.ts`**: inicia quando `config.investmentSync.enabled === true`; no `shutdown()`, chama `await stop()` (com timeout de segurança antes de fechar `logWriter` e sair).

### Task 8 — Atualização das Skills e Contrato de Auditoria
- **[MODIFY] `.agents/skills/arquitetura-camadas/SKILL.md`** (seções 1 e 4)
- **[MODIFY] `.agents/skills/fronteira-pluggy/SKILL.md`** (regra 6)
- **[MODIFY] `openspec/changes/pluggy-complete-data-capture/specs/pluggy-raw-payload-audit/spec.md`** (registrar exceção explícita do trigger `SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC` insert-only).

### Task 9 — Testes e Verificação
- **Entidade**: `tests/entities/pluggy-investment-transaction-schedule.test.ts`.
- **Migrations & Contrato de Model**:
  - `tests/infra/db/models/pluggy-investment-transaction-schedule-model.contract.test.ts` (colunas, `allowNull`, `comment`, índices e reversibilidade do `down`).
  - Manter `tests/infra/db/migrations/comentar-colunas-de-lista.test.ts` validando o vocabulário histórico da migration `20261117230000` + adicionar teste validando o efeito cumulativo das duas migrations e o `down` da nova.
- **Repositórios (integração MySQL)**:
  - `tests/adapters/repositories/pluggy-investment-transaction-schedule.rep.test.ts` incluindo testes sincronizados com 2 conexões MySQL para: disputa de claim concorrente, **vencimento sem retomada**, **espera pelo lock atravessando o vencimento**, bloqueio de gravação após expiração, e `markInactiveByItemId` sob vínculo ausente/inativo.
  - Atualizar `pluggy-credential-item.rep.test.ts` (`findAllActiveItemIds`, `lockActiveByItemId`) e `pluggy-investment-transaction.rep.test.ts` (`insertIfMissing`, `existsForInvestment`).
- **Interactors e Impls**:
  - Unitários com fake para os 2 interactors (incluindo fatia prioritária/normal, `excludeIds`, lista vazia nos 3 cenários, interrupção por `shouldStop`).
  - Integração MySQL para os 2 `*Impl` (incluindo `item/deleted` entre `GET` e commit, agenda nova com histórico já salvo e resposta vazia, rollback em perda de posse, `raw` só em transação nova sem sobrescrever correções, **retomada a partir de `next_page > 1`**, **avanço atômico de `next_page` junto da página e rollback preservando `next_page`**, **reset para `1` ao concluir `DONE`**, **preservação de `next_page` em falha/`429`/`stop()`** e **reset explícito quando `startPage > totalPages`**).
- **Infra**:
  - Atualizar `config.test.ts`, `test-app-config.ts`, `register.test.ts` (resolvendo os 2 interactors em escopos reais).
  - `tests/infra/worker/scheduled-investment-sync.test.ts`: disparo no boot, zero sobreposição, **webhook pendente enquanto descoberta detém o lease** (incluindo a ordem `Worker 1 libera -> drainer devolve a PENDING`), e **`stop()` durante paginação** sem marcar `DONE` nem incrementar `attempts`.
  - Incluir na suíte de integração teste de mudança de listagem entre rodadas com `totalPages` constante (confirmando que retomada `startPage > 1` não marca `last_synced_at` prematuramente e o ciclo seguinte a partir da página `1` captura o registro deslocado).
- **Gates obrigatórios**: `npm run lint`, `npm run type-check`, `npm test`, `npm run build` + verificação `EXPLAIN` dos 2 índices no MySQL 8.4.

---

## Validação com Codex

- **Sessão (`thread_id`)**: `01a24acc-a6b0-7912-9029-d6f7ddef8819` (4 rodadas iterativas em modo `read-only`).
- **Mudanças incorporadas a partir da revisão**:
  1. Worker 1 não escreve mais em `radar_pluggy_positions`/`snapshots` (fica exclusivo de `SyncPluggyPosition`), adquire `PluggyItemIngestionLeaseRep` por item e dispara redrenagem de webhook pendente ao liberar o lease (com fechamento da janela pós-`releaseToPending` em `webhook-drainer.ts`).
  2. Worker 2 passa a operar em **insert-only** (`insertIfMissing` + `raw` na mesma transação), eliminando corrida de sobrescrita contra `LoadPluggyHistory`.
  3. Validação de posse por PK com `SELECT ... FOR UPDATE` seguida de conferência separada contra `NOW(3)` do MySQL na mesma transação, precedida de lock em `radar_pluggy_credential_items` em ordem fixa.
  4. `next_page` para retomada de paginações longas: avança atomicamente por página, reseta para `1` sem avançar `last_synced_at` quando `startPage > 1` (reconciliado na rodada seguinte a partir da página 1), e faz reset explícito em `PAGE_MISMATCH`/`totalPages < startPage`/vazio com `total > 0`.
  5. Reativação `INACTIVE -> PENDING` em `registerIfMissing` para vínculo ativo e classificação de lista vazia com histórico existente + `radar_pluggy_consents` + `radar_pluggy_item_observations`.
  6. Dois índices dedicados sem `CASE WHEN` no `ORDER BY`, fatia anti-starvation no lote, `excludeIds` no lote, `stop(): Promise<void>` gracioso, `pluggyCode` em `last_error` e exceção explícita em `pluggy-raw-payload-audit`.
