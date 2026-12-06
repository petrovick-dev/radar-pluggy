# Padrões Aplicados — Agendamento de Ativos e Transações de Investimento

O arquivo `agent-os/standards/index.yml` deste repositório está vazio; os padrões normativos do projeto vivem nas skills em `.agents/skills/` e em `GEMINI.md`:

---

## 1. `arquitetura-camadas`
- **Pasta fechada**:
  - Entidade forte em `src/entities/`
  - Casos de uso em `src/interactors/<objeto>/<acao>/` (apenas `.interactor.ts` e `.types.ts`)
  - Implementação do gateway do caso de uso em `src/adapters/gateways/<objeto>/<acao>-<objeto>.impl.ts`
  - Repositórios em `src/adapters/repositories/<nome>.rep.ts`
  - Models e migrations em `src/infra/db/models/` e `src/infra/db/migrations/`
  - Workers periódicos em `src/infra/worker/` (exceção explícita documentada nas seções 1 e 4 da skill, conforme ADR seção 40)
- **Regra de dependência (1 caso de uso = 1 gateway)**: construtor do interactor recebe apenas `params: AppContainer` e extrai um único gateway `*Impl`. Retorno sempre `{ data }` ou `{ error }`, nunca lançando exceção para fora do `execute()`.
- **Transação no escopo**: `startProcess()`, `terminateProcess()`, `cancelProcess()` vivem apenas no `*Impl` para escritas curtas no banco (paginação HTTP ocorre **sempre fora** de transação); repositórios leem `this.getTransaction(DB_NAMES.MAIN)`. Proibido passar `tx` por parâmetro.
- **Ordem única de lock em transações (`READ COMMITTED`)**: sempre adquirir lock de vínculo (`radar_pluggy_credential_items ... FOR UPDATE`) antes do lock de agenda (`radar_pluggy_investment_transaction_schedules ... FOR UPDATE`).
- **Nomenclatura de campo injetado**: nome do campo = nome da classe em `camelCase` = chave em `AppContainer` (`infra/bootstrap/register.ts`).

## 2. `modelagem-de-dados`
- **Isolamento de banco**: criar/alterar apenas tabelas com prefixo `radar_pluggy_`. Nunca tocar `people`, `custody_accounts` ou tabelas de outro repositório.
- **Nomenclatura**: tabela e índice físicos usam `radar_pluggy_` (`radar_pluggy_investment_transaction_schedules`, `uq_radar_pluggy_inv_tx_schedules_item_investment`); classes e arquivos TypeScript não levam o prefixo `radar_pluggy_`.
- **Coluna de lista com `comment`**: toda coluna `STRING` de vocabulário fechado tem `comment` na migration listando a constante do código e todos os seus valores. Valor novo em constante existente (`PLUGGY_CALL_TRIGGERS`) exige nova migration via `changeColumn` (nunca editar `20261117230000-comentar-colunas-de-lista-radar-pluggy.cjs`).
- **Idempotência e reversibilidade**: `findOrCreate` / `UPDATE ... WHERE` condicional; `down` desfaz índices e tabelas na ordem inversa.

## 3. `fronteira-pluggy`
- **Fronteira Decimal (regra 1)**: conversão `number -> Decimal` na borda dos gateways (`PluggyInvestmentsGateway`, `PluggyInvestmentTransactionsGateway`).
- **Vazio não é zero (regra 3)**: lista vazia (`startPage === 1 && page === 1 && total === 0 && results.length === 0`) não sobrescreve nem apaga dados e avalia estado local (`radar_pluggy_consents` e `radar_pluggy_item_observations`) + existência prévia de transações para distinguir vazio legítimo, expiração/revogação (estado de reconexão) e estado inconclusivo.
- **Sem `PATCH /items` em batch (regra 7)**: workers fazem somente leituras `GET` (fronteira A).
- **Regra 6 (atualização explícita)**: registrar a leitura periódica agendada via `radar_pluggy_investment_transaction_schedules` como exceção explícita de leitura `GET`.

## 4. `padroes-de-engenharia` e Auditoria (`pluggy-raw-payload-audit`)
- **Entidade forte**: construtor privado, `create` (rejeitando propriedades inesperadas) e `reconstitute`, getters imutáveis e transições de estado encapsuladas na entidade (`startExecution`, `completeExecution`, `failExecution`, `isEligibleAt`).
- **Sem retry customizado em volta do SDK**: falhas de rede/429 da Pluggy falham o ativo naquele ciclo e o reagendamento via tabela (`next_run_at = +3 min`) retoma no próximo ciclo elegível.
- **Exceção explícita ao contrato `pluggy-raw-payload-audit`**: no trigger `SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC`, a persistência é **insert-only** — grava o par `(transação nova + raw)` na mesma transação atômica quando a transação ainda não existe, e ignora transações já existentes sem duplicar `raw` nem sobrescrever correções do `LoadPluggyHistory`.
- **TypeScript estrito (`exactOptionalPropertyTypes`)**: nunca atribuir `undefined` explícito a campos opcionais (`campo?: T`); usar `withDefined` / spread condicional.
