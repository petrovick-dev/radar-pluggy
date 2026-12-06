import type { AppContainer } from '../../../infra/bootstrap/register.js'
import { ApplicationError } from '../../../shared/application-error.js'
import type {
  ClaimedInvestmentSchedule,
  SyncPluggyInvestmentTransactionGateway,
  SyncPluggyInvestmentTransactionInput,
  SyncPluggyInvestmentTransactionOutput,
} from './sync-pluggy-investment-transaction.types.js'

const PAGINATION_RESET_ERROR_TYPES = new Set([
  'PLUGGY_INVESTMENT_TRANSACTIONS_PAGE_MISMATCH',
  'PLUGGY_INVESTMENT_TRANSACTIONS_INVALID_PAGE',
])

// Sincroniza transações de investimento ativo por ativo a partir da tabela de agendamento,
// operando em insert-only com retomada de `next_page` e preservação da fila normal contra starvation.
export class SyncPluggyInvestmentTransactionInteractor {
  private readonly gateway: SyncPluggyInvestmentTransactionGateway

  constructor(params: AppContainer) {
    this.gateway = params.syncPluggyInvestmentTransactionImpl
  }

  async execute(input: SyncPluggyInvestmentTransactionInput): Promise<SyncPluggyInvestmentTransactionOutput> {
    const { batchSize, scheduleDelayMs, shouldStop } = input
    this.gateway.addContext({ messageType: 'SYNC_PLUGGY_INVESTMENT_TRANSACTION', batchSize })

    let schedulesProcessed = 0
    let schedulesFailed = 0
    let schedulesDeactivated = 0
    let transactionsObserved = 0
    let newTransactionsCreated = 0

    try {
      const priorityQuota = Math.ceil(batchSize / 2)
      let priorityUsed = 0
      const excludeIds: number[] = []

      for (let slot = 0; slot < batchSize; slot++) {
        if (shouldStop?.()) {
          break
        }

        const preferNewFirst = priorityUsed < priorityQuota
        const claimed = await this.claimWithAntiStarvation(preferNewFirst, scheduleDelayMs, excludeIds)
        if (!claimed) {
          break
        }

        excludeIds.push(claimed.scheduleId)
        if (claimed.hasLastSyncedAt === false && preferNewFirst) {
          priorityUsed++
        }

        if (shouldStop?.()) {
          break
        }

        const outcome = await this.processSchedule(claimed, scheduleDelayMs, shouldStop)
        schedulesProcessed += outcome.processed
        schedulesFailed += outcome.failed
        schedulesDeactivated += outcome.deactivated
        transactionsObserved += outcome.transactionsObserved
        newTransactionsCreated += outcome.newTransactionsCreated

        if (outcome.stopped) {
          break
        }
      }

      this.gateway.logInfo('Lote agendado de transações de investimento concluído', {
        schedulesProcessed,
        schedulesFailed,
        schedulesDeactivated,
        transactionsObserved,
        newTransactionsCreated,
      })

      return {
        data: {
          schedulesProcessed,
          schedulesFailed,
          schedulesDeactivated,
          transactionsObserved,
          newTransactionsCreated,
        },
      }
    } catch (err) {
      this.gateway.logError('Erro inesperado no lote agendado de transações de investimento', { err })
      if (err instanceof ApplicationError) {
        return { error: err }
      }
      return { error: new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_BATCH_FAILED') }
    }
  }

  private async claimWithAntiStarvation(
    preferNewFirst: boolean,
    lockDurationMs: number,
    excludeIds: number[],
  ): Promise<ClaimedInvestmentSchedule | undefined> {
    const primary = await this.gateway.claimNextDueSchedule({
      preferNew: preferNewFirst,
      lockDurationMs,
      excludeIds,
    })
    if (primary) {
      return primary
    }
    return this.gateway.claimNextDueSchedule({
      preferNew: !preferNewFirst,
      lockDurationMs,
      excludeIds,
    })
  }

  private async processSchedule(
    claimed: ClaimedInvestmentSchedule,
    scheduleDelayMs: number,
    shouldStop: (() => boolean) | undefined,
  ): Promise<{
    processed: number
    failed: number
    deactivated: number
    transactionsObserved: number
    newTransactionsCreated: number
    stopped: boolean
  }> {
    const active = await this.gateway.checkItemLinkActive(claimed.itemId)
    if (!active) {
      await this.gateway.deactivateItemSchedules(claimed.itemId)
      return {
        processed: 0,
        failed: 0,
        deactivated: 1,
        transactionsObserved: 0,
        newTransactionsCreated: 0,
        stopped: false,
      }
    }

    let transactionsObserved = 0
    let newTransactionsCreated = 0

    const assertCanContinue = async (): Promise<void> => {
      if (shouldStop?.()) {
        throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_STOPPED', {
          scheduleId: claimed.scheduleId,
        })
      }
      const valid = await this.gateway.isLockStillValid(claimed.scheduleId, claimed.lockToken)
      if (!valid) {
        throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST', {
          scheduleId: claimed.scheduleId,
        })
      }
    }

    try {
      let isFirstInRun = true
      for await (const page of this.gateway.readTransactionPages(
        claimed.itemId,
        claimed.investmentId,
        claimed.nextPage,
        assertCanContinue,
      )) {
        if (isFirstInRun) {
          isFirstInRun = false

          if (claimed.nextPage > 1 && (page.totalPages < claimed.nextPage || page.results.length === 0)) {
            await this.tryFailSchedule(
              claimed.scheduleId,
              claimed.lockToken,
              scheduleDelayMs,
              'PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET',
              true,
            )
            return { processed: 0, failed: 1, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
          }

          if (claimed.nextPage === 1 && page.page === 1 && page.total === 0 && page.results.length === 0) {
            const evaluation = await this.gateway.evaluateEmptySource(
              claimed.itemId,
              claimed.investmentId,
              claimed.hasLastSyncedAt,
            )
            if (evaluation.kind !== 'VALID_EMPTY') {
              await this.tryFailSchedule(
                claimed.scheduleId,
                claimed.lockToken,
                scheduleDelayMs,
                evaluation.errorType,
                false,
              )
              return { processed: 0, failed: 1, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
            }

            const completion = await this.gateway.completeEmptySchedule({
              scheduleId: claimed.scheduleId,
              itemId: claimed.itemId,
              lockToken: claimed.lockToken,
              startedAt: claimed.startedAt,
              scheduleDelayMs,
            })
            if (!completion.itemActive) {
              await this.gateway.deactivateItemSchedules(claimed.itemId)
              return { processed: 0, failed: 0, deactivated: 1, transactionsObserved, newTransactionsCreated, stopped: false }
            }
            return { processed: 1, failed: 0, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
          }
        }

        if (page.results.length === 0 && page.total > 0) {
          const resetPage = claimed.nextPage > 1
          await this.tryFailSchedule(
            claimed.scheduleId,
            claimed.lockToken,
            scheduleDelayMs,
            resetPage
              ? 'PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET'
              : 'PLUGGY_INVESTMENT_TRANSACTIONS_UNEXPECTED_EMPTY_PAGE',
            resetPage,
          )
          return { processed: 0, failed: 1, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
        }

        const committed = await this.gateway.commitTransactionPage({
          scheduleId: claimed.scheduleId,
          itemId: claimed.itemId,
          investmentId: claimed.investmentId,
          lockToken: claimed.lockToken,
          startedAt: claimed.startedAt,
          startPage: claimed.nextPage,
          page: page.page,
          totalPages: page.totalPages,
          scheduleDelayMs,
          transactions: page.results,
        })

        if (!committed.itemActive) {
          await this.gateway.deactivateItemSchedules(claimed.itemId)
          return { processed: 0, failed: 0, deactivated: 1, transactionsObserved, newTransactionsCreated, stopped: false }
        }

        transactionsObserved += page.results.length
        newTransactionsCreated += committed.newTransactionsCreated
      }

      return { processed: 1, failed: 0, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
    } catch (err) {
      if (
        shouldStop?.() ||
        (err instanceof ApplicationError && err.errorType === 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_STOPPED')
      ) {
        this.gateway.logInfo('Execução do ativo interrompida voluntariamente antes de concluir', {
          scheduleId: claimed.scheduleId,
          investmentId: claimed.investmentId,
        })
        return { processed: 0, failed: 0, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: true }
      }

      if (err instanceof ApplicationError && err.errorType === 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST') {
        this.gateway.logWarn('Posse da agenda perdida durante execução, abortando sem sobrescrever', {
          scheduleId: claimed.scheduleId,
          investmentId: claimed.investmentId,
        })
        return { processed: 0, failed: 1, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
      }

      const resetPage = claimed.nextPage > 1 && isPaginationResetCandidate(err)
      const errorSummary = resetPage
        ? 'PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET'
        : formatErrorSummary(err)

      this.gateway.logError('Falha ao sincronizar transações do ativo agendado', {
        scheduleId: claimed.scheduleId,
        itemId: claimed.itemId,
        investmentId: claimed.investmentId,
        errorSummary,
      })

      await this.tryFailSchedule(claimed.scheduleId, claimed.lockToken, scheduleDelayMs, errorSummary, resetPage)
      return { processed: 0, failed: 1, deactivated: 0, transactionsObserved, newTransactionsCreated, stopped: false }
    }
  }

  private async tryFailSchedule(
    scheduleId: number,
    lockToken: Date,
    retryDelayMs: number,
    errorSummary: string,
    resetPage: boolean,
  ): Promise<void> {
    try {
      await this.gateway.failSchedule({
        scheduleId,
        lockToken,
        retryDelayMs,
        errorSummary,
        resetPage,
      })
    } catch (err) {
      if (err instanceof ApplicationError && err.errorType === 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST') {
        this.gateway.logWarn('Posse já havia expirado ao registrar falha na agenda', { scheduleId })
        return
      }
      throw err
    }
  }
}

function isPaginationResetCandidate(err: unknown): boolean {
  if (!(err instanceof ApplicationError)) {
    return false
  }
  if (PAGINATION_RESET_ERROR_TYPES.has(err.errorType)) {
    return true
  }
  const code = extractErrorCode(err.details)
  return code === '400' || code === '404' || code === '416' || code === '422'
}

function formatErrorSummary(err: unknown): string {
  if (!(err instanceof ApplicationError)) {
    return 'PLUGGY_INVESTMENT_TRANSACTION_SYNC_FAILED'
  }
  const code = extractErrorCode(err.details)
  return code !== undefined ? `${err.errorType}:${code}` : err.errorType
}

function extractErrorCode(details: Record<string, unknown> | undefined): string | undefined {
  if (!details) {
    return undefined
  }
  const candidate = details.pluggyCode ?? details.status
  if (typeof candidate === 'number' || typeof candidate === 'string') {
    return String(candidate)
  }
  return undefined
}
