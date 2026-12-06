import type { Decimal } from 'decimal.js'
import type { ApplicationError } from '../../../shared/application-error.js'
import type { DefaultGateway } from '../../default/default-gateway.js'

export interface ClaimedInvestmentSchedule {
  scheduleId: number
  itemId: string
  investmentId: string
  nextPage: number
  hasLastSyncedAt: boolean
  startedAt: Date
  lockToken: Date
}

export interface TransactionPageItem {
  transactionId: string
  investmentId: string
  type: string
  movementType: string | undefined
  quantity: Decimal | undefined
  value: Decimal | undefined
  amount: Decimal | undefined
  netAmount: Decimal | undefined
  priceFactor: Decimal | undefined
  indexerPercentage: Decimal | undefined
  agreedRate: Decimal | undefined
  date: Date
  tradeDate: Date | undefined
  description: string | undefined
  brokerageNumber: string | undefined
  serviceTax: Decimal | undefined
  brokerageFee: Decimal | undefined
  incomeTax: Decimal | undefined
  tradingAssetsNoticeFee: Decimal | undefined
  maintenanceFee: Decimal | undefined
  settlementFee: Decimal | undefined
  clearingFee: Decimal | undefined
  stockExchangeFee: Decimal | undefined
  custodyFee: Decimal | undefined
  operatingFee: Decimal | undefined
  other: Decimal | undefined
  iof: Decimal | undefined
  iofProvision: Decimal | undefined
  raw: Record<string, unknown>
}

export interface TransactionPageData {
  results: TransactionPageItem[]
  page: number
  total: number
  totalPages: number
}

export type EmptySourceEvaluation =
  | { kind: 'VALID_EMPTY' }
  | { kind: 'RECONNECT_REQUIRED' | 'SOURCE_UNAVAILABLE' | 'INCONCLUSIVE'; errorType: string }

export interface SyncPluggyInvestmentTransactionGateway extends DefaultGateway {
  claimNextDueSchedule(options: {
    preferNew: boolean
    lockDurationMs: number
    excludeIds: number[]
  }): Promise<ClaimedInvestmentSchedule | undefined>

  checkItemLinkActive(itemId: string): Promise<boolean>
  deactivateItemSchedules(itemId: string): Promise<void>
  isLockStillValid(scheduleId: number, lockToken: Date): Promise<boolean>

  readTransactionPages(
    itemId: string,
    investmentId: string,
    startPage: number,
    assertCanContinue: () => Promise<void>,
  ): AsyncGenerator<TransactionPageData>

  commitTransactionPage(input: {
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
  }): Promise<{ newTransactionsCreated: number; itemActive: boolean }>

  evaluateEmptySource(
    itemId: string,
    investmentId: string,
    hasLastSyncedAt: boolean,
  ): Promise<EmptySourceEvaluation>

  completeEmptySchedule(input: {
    scheduleId: number
    itemId: string
    lockToken: Date
    startedAt: Date
    scheduleDelayMs: number
  }): Promise<{ itemActive: boolean }>

  failSchedule(input: {
    scheduleId: number
    lockToken: Date
    retryDelayMs: number
    errorSummary: string
    resetPage: boolean
  }): Promise<void>
}

export interface SyncPluggyInvestmentTransactionInput {
  batchSize: number
  scheduleDelayMs: number
  shouldStop?: (() => boolean) | undefined
}

export interface SyncPluggyInvestmentTransactionResult {
  schedulesProcessed: number
  schedulesFailed: number
  schedulesDeactivated: number
  transactionsObserved: number
  newTransactionsCreated: number
}

export interface SyncPluggyInvestmentTransactionOutput {
  data?: SyncPluggyInvestmentTransactionResult
  error?: ApplicationError
}
