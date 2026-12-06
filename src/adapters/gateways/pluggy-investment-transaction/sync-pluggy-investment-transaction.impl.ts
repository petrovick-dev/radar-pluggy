import type { AppContainer } from '../../../infra/bootstrap/register.js'
import type {
  ClaimedInvestmentSchedule,
  EmptySourceEvaluation,
  SyncPluggyInvestmentTransactionGateway,
  TransactionPageData,
  TransactionPageItem,
} from '../../../interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.types.js'
import type { PluggyConsentRep } from '../../repositories/pluggy-consent.rep.js'
import type { PluggyCredentialItemRep } from '../../repositories/pluggy-credential-item.rep.js'
import type { PluggyCredentialRep } from '../../repositories/pluggy-credential.rep.js'
import type { PluggyInvestmentTransactionRawRep } from '../../repositories/pluggy-investment-transaction-raw.rep.js'
import type { PluggyInvestmentTransactionScheduleRep } from '../../repositories/pluggy-investment-transaction-schedule.rep.js'
import type { PluggyInvestmentTransactionRep } from '../../repositories/pluggy-investment-transaction.rep.js'
import type { PluggyItemObservationRep } from '../../repositories/pluggy-item-observation.rep.js'
import DefaultInteractorGatewayImpl from '../default-gateway.impl.js'
import type { PluggyInvestmentTransactionsGateway } from '../pluggy-investment-transactions.gateway.js'
import type { PluggyItemCredentialResolver } from '../pluggy-item-credential.resolver.js'
import type { PluggyProductKey, PluggyProductStatus } from '../pluggy-items.gateway.js'
import { isUsable } from '../pluggy-source-state.js'

export default class SyncPluggyInvestmentTransactionImpl
  extends DefaultInteractorGatewayImpl
  implements SyncPluggyInvestmentTransactionGateway
{
  private readonly pluggyItemCredentialResolver: PluggyItemCredentialResolver
  private readonly pluggyInvestmentTransactionsGateway: PluggyInvestmentTransactionsGateway
  private readonly pluggyCredentialItemRep: PluggyCredentialItemRep
  private readonly pluggyCredentialRep: PluggyCredentialRep
  private readonly pluggyInvestmentTransactionScheduleRep: PluggyInvestmentTransactionScheduleRep
  private readonly pluggyInvestmentTransactionRep: PluggyInvestmentTransactionRep
  private readonly pluggyInvestmentTransactionRawRep: PluggyInvestmentTransactionRawRep
  private readonly pluggyConsentRep: PluggyConsentRep
  private readonly pluggyItemObservationRep: PluggyItemObservationRep

  constructor(params: AppContainer) {
    super(params)
    this.pluggyItemCredentialResolver = params.pluggyItemCredentialResolver
    this.pluggyInvestmentTransactionsGateway = params.pluggyInvestmentTransactionsGateway
    this.pluggyCredentialItemRep = params.pluggyCredentialItemRep
    this.pluggyCredentialRep = params.pluggyCredentialRep
    this.pluggyInvestmentTransactionScheduleRep = params.pluggyInvestmentTransactionScheduleRep
    this.pluggyInvestmentTransactionRep = params.pluggyInvestmentTransactionRep
    this.pluggyInvestmentTransactionRawRep = params.pluggyInvestmentTransactionRawRep
    this.pluggyConsentRep = params.pluggyConsentRep
    this.pluggyItemObservationRep = params.pluggyItemObservationRep
  }

  async claimNextDueSchedule(options: {
    preferNew: boolean
    lockDurationMs: number
    excludeIds: number[]
  }): Promise<ClaimedInvestmentSchedule | undefined> {
    const claimed = await this.pluggyInvestmentTransactionScheduleRep.claimNextDue({
      preferNew: options.preferNew,
      lockDurationMs: options.lockDurationMs,
      excludeIds: options.excludeIds,
    })
    if (!claimed) {
      return undefined
    }
    return {
      scheduleId: claimed.schedule.requireId(),
      itemId: claimed.schedule.getItemId(),
      investmentId: claimed.schedule.getInvestmentId(),
      nextPage: claimed.schedule.getNextPage(),
      hasLastSyncedAt: claimed.schedule.getLastSyncedAt() !== undefined,
      startedAt: claimed.startedAt,
      lockToken: claimed.lockToken,
    }
  }

  async checkItemLinkActive(itemId: string): Promise<boolean> {
    const link = await this.pluggyCredentialItemRep.findByItemId(itemId)
    if (!link || link.inactiveAt !== undefined) {
      return false
    }
    const credential = await this.pluggyCredentialRep.findById(link.credentialId)
    return credential !== undefined
  }

  async deactivateItemSchedules(itemId: string): Promise<void> {
    await this.startProcess()
    try {
      const stillActive = await this.pluggyCredentialItemRep.lockActiveByItemId(itemId)
      if (!stillActive) {
        await this.pluggyInvestmentTransactionScheduleRep.markInactiveByItemId(itemId)
      }
      await this.terminateProcess()
    } catch (err) {
      await this.cancelProcess()
      throw err
    }
  }

  isLockStillValid(scheduleId: number, lockToken: Date): Promise<boolean> {
    return this.pluggyInvestmentTransactionScheduleRep.isLockStillValid(scheduleId, lockToken)
  }

  async *readTransactionPages(
    itemId: string,
    investmentId: string,
    startPage: number,
    assertCanContinue: () => Promise<void>,
  ): AsyncGenerator<TransactionPageData> {
    const client = await this.pluggyItemCredentialResolver.clientFor(itemId)
    const pages = this.pluggyInvestmentTransactionsGateway.fetchTransactionPages(investmentId, client, startPage)

    try {
      while (true) {
        await assertCanContinue()
        const next = await pages.next()
        if (next.done) {
          break
        }
        yield next.value
        // Ao concluir a última página (ou detectar página além do total), encerra sem revalidar o
        // lock: o chamador já transicionou o estado da agenda de RUNNING para DONE/PENDING.
        if (next.value.page >= next.value.totalPages) {
          break
        }
      }
    } finally {
      await pages.return?.(undefined)
    }
  }

  async commitTransactionPage(input: {
    scheduleId: number
    itemId: string
    investmentId: string
    lockToken: Date
    startedAt: Date
    startPage: number
    page: number
    totalPages: number
    scheduleDelayMs: number
    transactions: TransactionPageItem[]
  }): Promise<{ newTransactionsCreated: number; itemActive: boolean }> {
    await this.startProcess()
    try {
      // Ordem única de locks em READ COMMITTED: 1º vínculo ativo, 2º agenda por PK + NOW(3).
      const active = await this.pluggyCredentialItemRep.lockActiveByItemId(input.itemId)
      if (!active) {
        await this.terminateProcess()
        return { newTransactionsCreated: 0, itemActive: false }
      }

      await this.pluggyInvestmentTransactionScheduleRep.assertActiveLock(input.scheduleId, input.lockToken)

      let newTransactionsCreated = 0
      const capturedAt = new Date()

      for (const transaction of input.transactions) {
        const { created } = await this.pluggyInvestmentTransactionRep.insertIfMissing({
          ...transaction,
          itemId: input.itemId,
          investmentId: input.investmentId,
        })
        if (created) {
          await this.pluggyInvestmentTransactionRawRep.save({
            itemId: input.itemId,
            investmentId: input.investmentId,
            transactionId: transaction.transactionId,
            rawPayload: transaction.raw,
            capturedAt,
          })
          newTransactionsCreated++
        }
      }

      if (input.page < input.totalPages) {
        await this.pluggyInvestmentTransactionScheduleRep.markPageCompleted(
          input.scheduleId,
          input.lockToken,
          input.page + 1,
        )
      } else {
        await this.pluggyInvestmentTransactionScheduleRep.markDone(
          input.scheduleId,
          input.lockToken,
          input.startedAt,
          input.scheduleDelayMs,
          input.startPage === 1,
        )
      }

      await this.terminateProcess()
      return { newTransactionsCreated, itemActive: true }
    } catch (err) {
      await this.cancelProcess()
      throw err
    }
  }

  async evaluateEmptySource(
    itemId: string,
    investmentId: string,
    hasLastSyncedAt: boolean,
  ): Promise<EmptySourceEvaluation> {
    const consent = await this.pluggyConsentRep.findByItemId(itemId)
    if (consent !== undefined) {
      const status = consent.statusAt(new Date())
      if (status === 'REVOKED') {
        return { kind: 'RECONNECT_REQUIRED', errorType: 'PLUGGY_CONSENT_REVOKED' }
      }
      if (status === 'EXPIRED') {
        return { kind: 'RECONNECT_REQUIRED', errorType: 'PLUGGY_CONSENT_EXPIRED' }
      }
    }

    const observation = await this.pluggyItemObservationRep.read(itemId)
    if (observation !== undefined) {
      const usable = isUsable(
        {
          executionStatus: observation.getExecutionStatus(),
          products: (observation.getStatusDetail() ?? {}) as Partial<Record<PluggyProductKey, PluggyProductStatus>>,
        },
        'INVESTMENT_TRANSACTIONS',
      )
      if (!usable) {
        return { kind: 'SOURCE_UNAVAILABLE', errorType: 'PLUGGY_ITEM_SOURCE_NOT_USABLE' }
      }
    }

    const hadTransactions =
      hasLastSyncedAt || (await this.pluggyInvestmentTransactionRep.existsForInvestment(itemId, investmentId))
    if (hadTransactions && (consent === undefined || observation === undefined)) {
      return { kind: 'INCONCLUSIVE', errorType: 'PLUGGY_INVESTMENT_TRANSACTIONS_EMPTY_INCONCLUSIVE' }
    }

    return { kind: 'VALID_EMPTY' }
  }

  async completeEmptySchedule(input: {
    scheduleId: number
    itemId: string
    lockToken: Date
    startedAt: Date
    scheduleDelayMs: number
  }): Promise<{ itemActive: boolean }> {
    await this.startProcess()
    try {
      const active = await this.pluggyCredentialItemRep.lockActiveByItemId(input.itemId)
      if (!active) {
        await this.terminateProcess()
        return { itemActive: false }
      }

      await this.pluggyInvestmentTransactionScheduleRep.markDone(
        input.scheduleId,
        input.lockToken,
        input.startedAt,
        input.scheduleDelayMs,
        true,
      )
      await this.terminateProcess()
      return { itemActive: true }
    } catch (err) {
      await this.cancelProcess()
      throw err
    }
  }

  async failSchedule(input: {
    scheduleId: number
    lockToken: Date
    retryDelayMs: number
    errorSummary: string
    resetPage: boolean
  }): Promise<void> {
    await this.startProcess()
    try {
      await this.pluggyInvestmentTransactionScheduleRep.markFailed(
        input.scheduleId,
        input.lockToken,
        input.retryDelayMs,
        input.errorSummary,
        input.resetPage,
      )
      await this.terminateProcess()
    } catch (err) {
      await this.cancelProcess()
      throw err
    }
  }
}
