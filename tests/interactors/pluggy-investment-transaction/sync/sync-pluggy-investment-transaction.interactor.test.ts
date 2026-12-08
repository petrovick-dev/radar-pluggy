import { Decimal } from 'decimal.js'
import { describe, expect, it, vi } from 'vitest'
import { SyncPluggyInvestmentTransactionInteractor } from '../../../../src/interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.interactor.js'
import type {
  ClaimedInvestmentSchedule,
  SyncPluggyInvestmentTransactionGateway,
  TransactionPageData,
} from '../../../../src/interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.types.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { ApplicationError } from '../../../../src/shared/application-error.js'

function claimed(overrides: Partial<ClaimedInvestmentSchedule> = {}): ClaimedInvestmentSchedule {
  return {
    scheduleId: 1,
    itemId: 'item-1',
    investmentId: 'inv-1',
    nextPage: 1,
    hasLastSyncedAt: false,
    startedAt: new Date('2026-12-06T10:00:00.000Z'),
    lockToken: new Date('2026-12-06T10:03:00.000Z'),
    ...overrides,
  }
}

function page(pageNum: number, totalPages: number, ids: string[], total = ids.length): TransactionPageData {
  return {
    page: pageNum,
    total,
    totalPages,
    results: ids.map((transactionId) => ({
      transactionId,
      investmentId: 'inv-1',
      type: 'BUY',
      movementType: undefined,
      quantity: new Decimal('1'),
      value: new Decimal('10'),
      amount: new Decimal('10'),
      netAmount: undefined,
      priceFactor: undefined,
      indexerPercentage: undefined,
      agreedRate: undefined,
      date: new Date('2026-12-01T00:00:00.000Z'),
      tradeDate: undefined,
      description: undefined,
      brokerageNumber: undefined,
      serviceTax: undefined,
      brokerageFee: undefined,
      incomeTax: undefined,
      tradingAssetsNoticeFee: undefined,
      maintenanceFee: undefined,
      settlementFee: undefined,
      clearingFee: undefined,
      stockExchangeFee: undefined,
      custodyFee: undefined,
      operatingFee: undefined,
      other: undefined,
      iof: undefined,
      iofProvision: undefined,
      raw: { id: transactionId },
    })),
  }
}

function baseGateway(
  overrides: Partial<SyncPluggyInvestmentTransactionGateway> = {},
): SyncPluggyInvestmentTransactionGateway {
  return {
    addContext: () => {},
    logInfo: () => {},
    logWarn: () => {},
    logError: () => {},
    claimNextDueSchedule: async () => undefined,
    checkItemLinkActive: async () => true,
    deactivateItemSchedules: async () => {},
    isLockStillValid: async () => true,
    async *readTransactionPages() {
      // vazio por default
    },
    commitTransactionPage: async ({ transactions }) => ({
      newTransactionsCreated: transactions.length,
      itemActive: true,
    }),
    completeEmptySchedule: async () => ({ itemActive: true }),
    failSchedule: async () => {},
    ...overrides,
  }
}

describe('SyncPluggyInvestmentTransactionInteractor', () => {
  it('reserva fatia para fila normal (anti-starvation) e aproveita sobra respeitando excludeIds', async () => {
    const newItems = [claimed({ scheduleId: 1 }), claimed({ scheduleId: 2 }), claimed({ scheduleId: 3 })]
    const normalItems = [
      claimed({ scheduleId: 10, hasLastSyncedAt: true }),
      claimed({ scheduleId: 11, hasLastSyncedAt: true }),
    ]
    const claimedOrder: number[] = []

    const gateway = baseGateway({
      claimNextDueSchedule: async ({ preferNew, excludeIds }) => {
        const pool = preferNew ? newItems : normalItems
        const found = pool.find((item) => !excludeIds.includes(item.scheduleId))
        if (found) {
          claimedOrder.push(found.scheduleId)
        }
        return found
      },
      async *readTransactionPages() {
        yield page(1, 1, ['tx-1'])
      },
    })

    const interactor = new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: gateway,
    } as unknown as AppContainer)

    // batchSize 4 => cota prioritária = 2 (pega 1 e 2), depois fila normal (pega 10 e 11).
    const output = await interactor.execute({ batchSize: 4, scheduleDelayMs: 180_000 })

    expect(output.data).toEqual({
      schedulesProcessed: 4,
      schedulesFailed: 0,
      schedulesDeactivated: 0,
      transactionsObserved: 4,
      newTransactionsCreated: 4,
    })
    expect(claimedOrder).toEqual([1, 2, 10, 11])
  })

  it('conclui página 1 vazia (total 0) sempre como DONE, inclusive quando hasLastSyncedAt já está preenchido', async () => {
    const failSpy = vi.fn(async () => {})
    const completeEmptySpy = vi.fn(async () => ({ itemActive: true }))

    let queue = [claimed({ scheduleId: 1, hasLastSyncedAt: false })]
    const gatewayFirstRun = baseGateway({
      claimNextDueSchedule: async ({ excludeIds }) => queue.find((item) => !excludeIds.includes(item.scheduleId)),
      async *readTransactionPages() {
        yield page(1, 1, [], 0)
      },
      completeEmptySchedule: completeEmptySpy,
      failSchedule: failSpy,
    })

    const outFirst = await new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: gatewayFirstRun,
    } as unknown as AppContainer).execute({ batchSize: 1, scheduleDelayMs: 180_000 })

    expect(outFirst.data?.schedulesProcessed).toBe(1)
    expect(outFirst.data?.schedulesFailed).toBe(0)

    queue = [claimed({ scheduleId: 2, hasLastSyncedAt: true })]
    const gatewaySecondRun = baseGateway({
      claimNextDueSchedule: async ({ excludeIds }) => queue.find((item) => !excludeIds.includes(item.scheduleId)),
      async *readTransactionPages() {
        yield page(1, 1, [], 0)
      },
      completeEmptySchedule: completeEmptySpy,
      failSchedule: failSpy,
    })

    const outSecond = await new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: gatewaySecondRun,
    } as unknown as AppContainer).execute({ batchSize: 1, scheduleDelayMs: 180_000 })

    expect(outSecond.data?.schedulesProcessed).toBe(1)
    expect(outSecond.data?.schedulesFailed).toBe(0)
    expect(completeEmptySpy).toHaveBeenCalledTimes(2)
    expect(failSpy).not.toHaveBeenCalled()
  })

  it('formata pluggyCode 429 em last_error preservando next_page, e reseta paginação quando startPage > totalPages', async () => {
    const failSpy = vi.fn(async () => {})
    const errorLogs: unknown[] = []
    const thrownUpstream = new ApplicationError('PLUGGY_INVESTMENT_TRANSACTIONS_UPSTREAM_ERROR', { pluggyCode: 429 })
    const queue = [claimed({ scheduleId: 1, nextPage: 3 }), claimed({ scheduleId: 2, nextPage: 4 })]

    const gateway = baseGateway({
      logError: (_message, extra) => errorLogs.push(extra),
      claimNextDueSchedule: async ({ excludeIds }) => queue.find((item) => !excludeIds.includes(item.scheduleId)),
      async *readTransactionPages(_itemId, _invId, startPage) {
        if (startPage === 3) {
          throw thrownUpstream
        }
        yield page(4, 2, [])
      },
      failSchedule: failSpy,
    })

    const output = await new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: gateway,
    } as unknown as AppContainer).execute({ batchSize: 2, scheduleDelayMs: 180_000 })

    expect(output.data?.schedulesFailed).toBe(2)
    expect(errorLogs).toHaveLength(1)
    expect((errorLogs[0] as { err?: unknown }).err).toBe(thrownUpstream)
    expect(errorLogs[0]).toMatchObject({ scheduleId: 1, itemId: 'item-1', investmentId: 'inv-1' })
    expect(failSpy).toHaveBeenNthCalledWith(1, {
      scheduleId: 1,
      lockToken: expect.any(Date),
      retryDelayMs: 180_000,
      errorSummary: 'PLUGGY_INVESTMENT_TRANSACTIONS_UPSTREAM_ERROR:429',
      resetPage: false,
    })
    expect(failSpy).toHaveBeenNthCalledWith(2, {
      scheduleId: 2,
      lockToken: expect.any(Date),
      retryDelayMs: 180_000,
      errorSummary: 'PLUGGY_INVESTMENT_TRANSACTIONS_PAGINATION_RESET',
      resetPage: true,
    })
  })

  it('interrupção voluntária por shouldStop entre páginas não chama failSchedule nem completa agenda', async () => {
    let stopping = false
    const failSpy = vi.fn(async () => {})
    const commitSpy = vi.fn(async () => ({ newTransactionsCreated: 1, itemActive: true }))

    const gateway = baseGateway({
      claimNextDueSchedule: async ({ excludeIds }) =>
        excludeIds.length === 0 ? claimed({ scheduleId: 1 }) : undefined,
      async *readTransactionPages(_itemId, _invId, _startPage, assertCanContinue) {
        await assertCanContinue()
        yield page(1, 2, ['tx-1'], 2)
        stopping = true
        await assertCanContinue()
        yield page(2, 2, ['tx-2'], 2)
      },
      commitTransactionPage: commitSpy,
      failSchedule: failSpy,
    })

    const output = await new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: gateway,
    } as unknown as AppContainer).execute({
      batchSize: 5,
      scheduleDelayMs: 180_000,
      shouldStop: () => stopping,
    })

    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(failSpy).not.toHaveBeenCalled()
    expect(output.data).toEqual({
      schedulesProcessed: 0,
      schedulesFailed: 0,
      schedulesDeactivated: 0,
      transactionsObserved: 1,
      newTransactionsCreated: 1,
    })
  })

  it('inativa agendas quando vínculo está inativo ou removido antes do GET', async () => {
    const deactivateSpy = vi.fn(async () => {})
    const gateway = baseGateway({
      claimNextDueSchedule: async ({ excludeIds }) =>
        excludeIds.length === 0 ? claimed({ scheduleId: 1, itemId: 'item-deleted' }) : undefined,
      checkItemLinkActive: async () => false,
      deactivateItemSchedules: deactivateSpy,
    })

    const output = await new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: gateway,
    } as unknown as AppContainer).execute({ batchSize: 1, scheduleDelayMs: 180_000 })

    expect(deactivateSpy).toHaveBeenCalledWith('item-deleted')
    expect(output.data?.schedulesDeactivated).toBe(1)
  })
})
