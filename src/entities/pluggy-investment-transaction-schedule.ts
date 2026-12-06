import { ApplicationError } from '../shared/application-error.js'

const ALLOWED_CREATE_FIELDS = new Set(['itemId', 'investmentId', 'nextRunAt', 'sourceUpdatedAt'])

export const INVESTMENT_TRANSACTION_SCHEDULE_STATES = [
  'PENDING',
  'RUNNING',
  'DONE',
  'FAILED',
  'INACTIVE',
] as const
export type InvestmentTransactionScheduleState = (typeof INVESTMENT_TRANSACTION_SCHEDULE_STATES)[number]

export const RUNNABLE_INVESTMENT_TRANSACTION_SCHEDULE_STATES = [
  'PENDING',
  'RUNNING',
  'DONE',
  'FAILED',
] as const

export interface CreatePluggyInvestmentTransactionScheduleProps {
  itemId: string
  investmentId: string
  nextRunAt: Date
  sourceUpdatedAt?: Date | undefined
}

export interface ReconstitutePluggyInvestmentTransactionScheduleProps {
  id: number
  itemId: string
  investmentId: string
  state: string
  nextPage: number
  nextRunAt: Date
  lastSyncedAt?: Date | undefined
  sourceUpdatedAt?: Date | undefined
  attempts: number
  lastError?: string | undefined
}

const MAX_ERROR_SUMMARY_LENGTH = 500

// Controle de agendamento por ativo (`radar_pluggy_investment_transaction_schedules`).
// Mantém 1 linha fixa por `(itemId, investmentId)`, usando `nextRunAt` simultaneamente para agendar
// a próxima leitura e controlar a janela máxima de execução em andamento (`RUNNING`).
export class PluggyInvestmentTransactionSchedule {
  private constructor(
    private readonly id: number | undefined,
    private readonly itemId: string,
    private readonly investmentId: string,
    private readonly state: InvestmentTransactionScheduleState,
    private readonly nextPage: number,
    private readonly nextRunAt: Date,
    private readonly lastSyncedAt: Date | undefined,
    private readonly sourceUpdatedAt: Date | undefined,
    private readonly attempts: number,
    private readonly lastError: string | undefined,
  ) {}

  static create(props: CreatePluggyInvestmentTransactionScheduleProps): PluggyInvestmentTransactionSchedule {
    assertNoUnexpectedFields(props)
    assertNonEmpty(props.itemId, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_ITEM_ID_MISSING')
    assertNonEmpty(props.investmentId, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_INVESTMENT_ID_MISSING')
    assertValidDate(props.nextRunAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_NEXT_RUN_AT_INVALID')
    if (props.sourceUpdatedAt !== undefined) {
      assertValidDate(props.sourceUpdatedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_SOURCE_UPDATED_AT_INVALID')
    }

    return new PluggyInvestmentTransactionSchedule(
      undefined,
      props.itemId,
      props.investmentId,
      'PENDING',
      1,
      props.nextRunAt,
      undefined,
      props.sourceUpdatedAt,
      0,
      undefined,
    )
  }

  static reconstitute(props: ReconstitutePluggyInvestmentTransactionScheduleProps): PluggyInvestmentTransactionSchedule {
    assertNonEmpty(props.itemId, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_ITEM_ID_MISSING')
    assertNonEmpty(props.investmentId, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_INVESTMENT_ID_MISSING')

    if (!isScheduleState(props.state)) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_STATE_UNKNOWN', {
        state: props.state,
        itemId: props.itemId,
        investmentId: props.investmentId,
      })
    }
    if (!Number.isInteger(props.nextPage) || props.nextPage < 1) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_NEXT_PAGE_INVALID', {
        nextPage: props.nextPage,
        itemId: props.itemId,
        investmentId: props.investmentId,
      })
    }
    if (!Number.isInteger(props.attempts) || props.attempts < 0) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_ATTEMPTS_INVALID', {
        attempts: props.attempts,
        itemId: props.itemId,
        investmentId: props.investmentId,
      })
    }
    assertValidDate(props.nextRunAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_NEXT_RUN_AT_INVALID')
    if (props.lastSyncedAt !== undefined) {
      assertValidDate(props.lastSyncedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LAST_SYNCED_AT_INVALID')
    }
    if (props.sourceUpdatedAt !== undefined) {
      assertValidDate(props.sourceUpdatedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_SOURCE_UPDATED_AT_INVALID')
    }

    return new PluggyInvestmentTransactionSchedule(
      props.id,
      props.itemId,
      props.investmentId,
      props.state,
      props.nextPage,
      props.nextRunAt,
      props.lastSyncedAt,
      props.sourceUpdatedAt,
      props.attempts,
      props.lastError,
    )
  }

  isEligibleAt(now: Date): boolean {
    return this.state !== 'INACTIVE' && this.nextRunAt.getTime() <= now.getTime()
  }

  startExecution(startedAt: Date, lockDurationMs: number): PluggyInvestmentTransactionSchedule {
    if (this.state === 'INACTIVE') {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_INACTIVE', {
        itemId: this.itemId,
        investmentId: this.investmentId,
      })
    }
    assertValidDate(startedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_STARTED_AT_INVALID')
    assertPositiveDuration(lockDurationMs, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_DURATION_INVALID')

    return new PluggyInvestmentTransactionSchedule(
      this.id,
      this.itemId,
      this.investmentId,
      'RUNNING',
      this.nextPage,
      new Date(startedAt.getTime() + lockDurationMs),
      this.lastSyncedAt,
      this.sourceUpdatedAt,
      this.attempts,
      this.lastError,
    )
  }

  advancePage(nextPage: number): PluggyInvestmentTransactionSchedule {
    if (this.state !== 'RUNNING') {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_NOT_RUNNING', {
        state: this.state,
        itemId: this.itemId,
        investmentId: this.investmentId,
      })
    }
    if (!Number.isInteger(nextPage) || nextPage <= this.nextPage) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_NEXT_PAGE_INVALID', {
        currentPage: this.nextPage,
        nextPage,
        itemId: this.itemId,
        investmentId: this.investmentId,
      })
    }

    return new PluggyInvestmentTransactionSchedule(
      this.id,
      this.itemId,
      this.investmentId,
      this.state,
      nextPage,
      this.nextRunAt,
      this.lastSyncedAt,
      this.sourceUpdatedAt,
      this.attempts,
      this.lastError,
    )
  }

  // Apenas varreduras completas da página 1 até a última avançam `lastSyncedAt` (`DONE`).
  // Retomadas (`startPage > 1`) voltam para `PENDING` com `nextPage = 1` para reconfirmar a partir
  // da página 1 no ciclo seguinte sem perder transações deslocadas entre rodadas.
  completeExecution(
    startedAt: Date,
    finishedAt: Date,
    resyncIntervalMs: number,
    advanceLastSyncedAt: boolean,
  ): PluggyInvestmentTransactionSchedule {
    assertValidDate(startedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_STARTED_AT_INVALID')
    assertValidDate(finishedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_FINISHED_AT_INVALID')
    assertPositiveDuration(resyncIntervalMs, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_RESYNC_INTERVAL_INVALID')

    const nextRunMs = Math.max(startedAt.getTime() + resyncIntervalMs, finishedAt.getTime() + resyncIntervalMs)
    return new PluggyInvestmentTransactionSchedule(
      this.id,
      this.itemId,
      this.investmentId,
      advanceLastSyncedAt ? 'DONE' : 'PENDING',
      1,
      new Date(nextRunMs),
      advanceLastSyncedAt ? finishedAt : this.lastSyncedAt,
      this.sourceUpdatedAt,
      0,
      undefined,
    )
  }

  failExecution(
    failedAt: Date,
    retryDelayMs: number,
    errorSummary: string,
    resetPage = false,
  ): PluggyInvestmentTransactionSchedule {
    assertValidDate(failedAt, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_FAILED_AT_INVALID')
    assertPositiveDuration(retryDelayMs, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_RETRY_DELAY_INVALID')
    assertNonEmpty(errorSummary, 'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_ERROR_SUMMARY_MISSING')

    return new PluggyInvestmentTransactionSchedule(
      this.id,
      this.itemId,
      this.investmentId,
      'FAILED',
      resetPage ? 1 : this.nextPage,
      new Date(failedAt.getTime() + retryDelayMs),
      this.lastSyncedAt,
      this.sourceUpdatedAt,
      this.attempts + 1,
      errorSummary.slice(0, MAX_ERROR_SUMMARY_LENGTH),
    )
  }

  deactivate(): PluggyInvestmentTransactionSchedule {
    return new PluggyInvestmentTransactionSchedule(
      this.id,
      this.itemId,
      this.investmentId,
      'INACTIVE',
      this.nextPage,
      this.nextRunAt,
      this.lastSyncedAt,
      this.sourceUpdatedAt,
      this.attempts,
      this.lastError,
    )
  }

  requireId(): number {
    if (this.id === undefined) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_ID_NOT_PERSISTED', {
        itemId: this.itemId,
        investmentId: this.investmentId,
      })
    }
    return this.id
  }

  getItemId(): string {
    return this.itemId
  }

  getInvestmentId(): string {
    return this.investmentId
  }

  getState(): InvestmentTransactionScheduleState {
    return this.state
  }

  getNextPage(): number {
    return this.nextPage
  }

  getNextRunAt(): Date {
    return this.nextRunAt
  }

  getLastSyncedAt(): Date | undefined {
    return this.lastSyncedAt
  }

  getSourceUpdatedAt(): Date | undefined {
    return this.sourceUpdatedAt
  }

  getAttempts(): number {
    return this.attempts
  }

  getLastError(): string | undefined {
    return this.lastError
  }
}

function isScheduleState(value: string): value is InvestmentTransactionScheduleState {
  return (INVESTMENT_TRANSACTION_SCHEDULE_STATES as readonly string[]).includes(value)
}

function assertNonEmpty(value: string | undefined, errorType: string): void {
  if (!value || value.trim().length === 0) {
    throw new ApplicationError(errorType)
  }
}

function assertValidDate(value: Date | undefined, errorType: string): void {
  if (value === undefined || !(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new ApplicationError(errorType)
  }
}

function assertPositiveDuration(value: number, errorType: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ApplicationError(errorType, { value })
  }
}

function assertNoUnexpectedFields(props: object): void {
  const forbidden = Object.keys(props).filter((key) => !ALLOWED_CREATE_FIELDS.has(key))
  if (forbidden.length > 0) {
    throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_UNEXPECTED_FIELD', { fields: forbidden })
  }
}
