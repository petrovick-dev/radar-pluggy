# Agendamento de Descoberta de Ativos e Transações de Investimento — Shaping Notes

## Escopo

Implementar uma rotina periódica em duas etapas para descobrir ativos por `item_id` (`GET /investments?itemId=...`) e buscar transações de investimento por `investment_id` (`GET /investments/{investmentId}/transactions`) na Pluggy de forma simples, previsível e escalável para milhares de ativos, utilizando uma tabela de controle fixa no MySQL e dois workers independentes controlados por configuração.

## Decisões

- **Sem controlador complexo de rate limit em memória**: o controle de tráfego contra o teto técnico da Pluggy (360 req/min/IP) é feito pela tabela de controle no MySQL combinada com intervalos e `batchSize` configuráveis nos workers.
- **Worker 1 — Descoberta de Ativos (`SCHEDULED_INVESTMENTS_SYNC`, por `item_id`)**:
  - Executa **na subida** do processo e repete a cada `discoveryIntervalMs` (padrão `300_000` ms = 5 min), sem sobreposição.
  - Lê todos os `item_id` ativos (`inactive_at IS NULL` em `radar_pluggy_credential_items`), com isolamento de erro por item.
  - Adquire o lease compartilhado `PluggyItemIngestionLeaseRep` por item (`acquireLeaseWithHeartbeat`, trigger `SCHEDULED_INVESTMENTS_SYNC`): se o item já estiver em ingestão por webhook/cadastro/carga manual, pula o item nesta rodada; checa `lease.guard.isLost()` antes de cada página e antes de gravar; ao liberar o lease, se houver evento `PENDING` em `radar_pluggy_webhook_events` para o item, dispara drenagem em background para nenhum webhook ficar aguardando nova notificação.
  - Lê `GET /investments?itemId=...` página a página **fora** de transação de banco.
  - **Apenas alimenta `radar_pluggy_investment_transaction_schedules`** (`registerIfMissing`, `next_run_at = NOW(3) + 3 min`, atualização monotônica de `source_updated_at` como versão observada; se uma linha existente estiver `INACTIVE` para um vínculo ativo, reativa para `PENDING` com `next_page = 1`) — **não** escreve em `radar_pluggy_positions` nem `radar_pluggy_position_snapshots` (a fotografia e sua reconciliação permanecem exclusivas de `SyncPluggyPosition`, eliminando qualquer corrida de posição).
- **Tabela nova `radar_pluggy_investment_transaction_schedules`** (controle, não histórico):
  - Sempre **1 linha fixa** por `(item_id, investment_id)` UNIQUE.
  - **Sem coluna `lease_until`**: a própria coluna `next_run_at` acumula agenda e trava temporária (`início + 3 min` gravado no claim). Se o processo cair no meio de uma execução `RUNNING`, após 3 min o `next_run_at` estará no passado e o ativo voltará a ser elegível automaticamente.
  - **Coluna `next_page` (`INTEGER UNSIGNED`, inicial `1`)**: persiste de qual página retomar a leitura em `GET /investments/{investmentId}/transactions`. Cada página `p` comitada avança `next_page = p + 1` na mesma transação; na última página (`p >= totalPages`), reseta `next_page = 1`.
    - **Garantia em retomada (`startPage > 1`)**: como a paginação numérica v1 da Pluggy não oferece cursor/snapshot imutável entre rodadas, a retomada é aproximada: somente uma execução que iniciou na página `1` e alcançou `totalPages` marca `DONE` com `last_synced_at = NOW(3)`. Quando `startPage > 1` chega à última página, reseta `next_page = 1`, agenda o próximo ciclo (sem avançar `last_synced_at` — ou reconfirma da página 1 na janela seguinte) garantindo que eventuais transações deslocadas entre páginas sejam capturadas.
    - **Reset explícito fora de faixa**: se `startPage > 1` falhar por `startPage > totalPages`, `PAGE_MISMATCH`, `4xx` ou página com `results.length === 0 && total > 0`, reseta `next_page = 1`, marca `FAILED` (`PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET`) e reagenda.
    - Em falha transitória / `429` / `stop()` / expiração de 3 min, `next_page` é preservado para retomar da página pendente.
  - Vocabulário fechado (`INVESTMENT_TRANSACTION_SCHEDULE_STATES`): `PENDING`, `RUNNING`, `DONE`, `FAILED`, `INACTIVE`.
  - **Prazo por execução**: `scheduleDelayMs` (3 min) atua como janela máxima por ciclo de um ativo. Se a paginação ultrapassar 3 min, a guarda `next_run_at > NOW(3)` interrompe antes da gravação após o vencimento, preservando `next_page` da última página salva para retomar no próximo ciclo elegível (e o mesmo `scheduleId` não é reivindicado duas vezes no mesmo lote).
- **Worker 2 — Transações de Investimento (`SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC`, por `investment_id`)**:
  - Roda a cada `transactionsIntervalMs` (padrão `60_000` ms = 1 min), sem sobreposição, pegando até `transactionsBatchSize` (padrão `10`) ativos elegíveis por ciclo.
  - **Separação anti-starvation no lote**: reserva fatia da fila normal quando houver demanda nas duas filas, podendo aproveitar capacidade ociosa se uma estiver vazia:
    - Prioritária: `state = 'PENDING' AND last_synced_at IS NULL AND next_run_at <= NOW(3)`.
    - Fila geral: `state IN ('PENDING', 'RUNNING', 'DONE', 'FAILED') AND next_run_at <= NOW(3)`.
  - **Posse estrita sob relógio do MySQL**: nas transações curtas de gravação de cada página e em `markDone`/`markFailed`, trava primeiro o vínculo ativo (`radar_pluggy_credential_items` com `FOR UPDATE`), depois trava a agenda (`SELECT ... FOR UPDATE` por PK) e **em instrução seguinte na mesma transação** confere `NOW(3)` do MySQL (`state = 'RUNNING'`, `next_run_at = :lockToken` e `next_run_at > NOW(3)`). Se perder posse ou vínculo, faz rollback e aborta.
  - **Insert-only para eliminar corrida com `LoadPluggyHistory`**: insere apenas transações novas (`findOrCreate` sem `update` quando já existe) junto com `radar_pluggy_investment_transaction_raw` na mesma transação curta por página (`created === true`). Correções de transações já salvas continuam sob `LoadPluggyHistory`.
  - **Tratamento de lista vazia (`total === 0` na pág. 1)**: consulta estado local (`radar_pluggy_consents` e `radar_pluggy_item_observations`) + existência prévia de transações em `radar_pluggy_investment_transactions` (sem chamadas extras à Pluggy):
    - Consentimento expirado/revogado ⇒ `FAILED` com erro explícito de reconexão (sem avançar `last_synced_at`).
    - Fonte localmente indisponível ⇒ `FAILED` reagendado.
    - Já existe `last_synced_at` ou transações salvas para o ativo e estado local inconclusivo ⇒ `FAILED` (`PLUGGY_INVESTMENT_TRANSACTIONS_EMPTY_INCONCLUSIVE`) e reagenda.
    - Estado local válido ou ativo sem histórico prévio e sem sinal de expiração/revogação ⇒ `DONE`.
  - **Vínculo inativo / credencial removida**: validado antes do `GET` e revalidado com lock na transação de gravação/conclusão; se ausente (`CASCADE`) ou `inactive_at IS NOT NULL`, transiciona as agendas do `item_id` para `INACTIVE` dentro de transação confirmando o estado do vínculo.
  - **Falha (`last_error`)**: marca `FAILED`, incrementa `attempts`, grava `errorType` normalizado com `pluggyCode`/`status` quando presente (ex.: `:429`) sem dado sensível, e agenda `next_run_at = failedAt + scheduleDelayMs`.
- **Configuração (`pluggy.investmentSync`)**: **desligado por padrão** (`enabled: false`) quando omitido em `config.json` / `CONFIG`.
- **Shutdown gracioso**: `stop(): Promise<void>` idempotente, cancela timers, interrompe entre itens/ativos/páginas (sem marcar `DONE` nem incrementar `attempts`, deixando eventual lock em voo expirar naturalmente pelo prazo) e aguarda o ciclo em voo antes de fechar o `logWriter`.
- **Fluxos existentes preservados**: webhook, cadastro de credencial e carga manual (`LoadPluggyHistoryInteractor`, `SyncPluggyPositionInteractor`) permanecem intactos.
- **Documentação / Contratos**: atualizar `arquitetura-camadas` (seções 1 e 4), `fronteira-pluggy` (regra 6) e declarar a exceção do trigger agendado insert-only no contrato `pluggy-raw-payload-audit` (Task 8).

## Contexto

- **Visuals:** Nenhum.
- **References:** `pluggy-webhook-event.ts`, `pluggy-webhook-event.rep.ts`, `pluggy-item-ingestion.ts`, `pluggy-item-ingestion-lease.rep.ts`, `pluggy-investment-transactions.gateway.ts`, `pluggy-investment-transaction.rep.ts`, `pluggy-consent.rep.ts`, `pluggy-item-observation.rep.ts`, `webhook-drainer.ts`, `src/index.ts`.
- **Product alignment:** `ADR-radar-pluggy-open-finance-consumo-sincronizacao.md` (seções 1, 5, 13, 26.3, 40).

## Validação com Codex

- **Sessão (`thread_id`)**: `01a24acc-a6b0-7912-9029-d6f7ddef8819` (4 rodadas iterativas em `read-only`).
- **Principais achados resolvidos nas 4 rodadas**:
  1. Worker 1 deixar fotografia com `SyncPluggyPosition` + usar `PluggyItemIngestionLeaseRep` + redrenar webhook pendente ao liberar lease (e fechar janela pós-`releaseToPending` em `webhook-drainer.ts` se o lease já tiver sido liberado).
  2. Worker 2 usar **insert-only** (`findOrCreate` sem `update`) para eliminar corrida de sobrescrita contra `LoadPluggyHistory` e manter atomicidade de auditoria `raw`.
  3. Validação de posse por PK com `SELECT ... FOR UPDATE` seguida de conferência separada contra `NOW(3)` do MySQL na mesma transação, precedida de lock em `radar_pluggy_credential_items` em ordem fixa.
  4. `next_page` para retomada de paginações longas com semântica explícita: retomada (`startPage > 1`) reseta `next_page = 1` ao chegar no fim sem avançar `last_synced_at` (reconciliado na rodada seguinte a partir da página 1), e reset explícito para `1` em `PAGE_MISMATCH`/`totalPages < startPage`/vazio com `total > 0`.
  5. Reativação automática de `INACTIVE -> PENDING` em `registerIfMissing` caso o mesmo `itemId` seja recadastrado após `CASCADE`.
  6. Índices otimizados para MySQL 8.4 (`(state, last_synced_at, next_run_at, id)` e `(next_run_at, id, state)`), anti-starvation no lote, `stop()` gracioso e exceção explícita em `pluggy-raw-payload-audit`.
