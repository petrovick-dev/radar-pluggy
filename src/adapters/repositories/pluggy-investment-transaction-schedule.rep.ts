import { Op, QueryTypes, type Model, type ModelStatic, type Sequelize } from 'sequelize'
import {
  PluggyInvestmentTransactionSchedule,
  RUNNABLE_INVESTMENT_TRANSACTION_SCHEDULE_STATES,
} from '../../entities/pluggy-investment-transaction-schedule.js'
import type { AppContainer, GetTransaction } from '../../infra/bootstrap/register.js'
import { DB_NAMES } from '../../infra/db/models.js'
import type { PluggyInvestmentTransactionScheduleRow } from '../../infra/db/models/pluggy-investment-transaction-schedule-model.js'
import { ApplicationError } from '../../shared/application-error.js'

export interface RegisterInvestmentScheduleInput {
  itemId: string
  investmentId: string
  delayMs: number
  sourceUpdatedAt?: Date | undefined
}

export interface ClaimNextDueScheduleOptions {
  preferNew: boolean
  lockDurationMs: number
  excludeIds?: number[] | undefined
}

export interface ClaimedInvestmentScheduleResult {
  schedule: PluggyInvestmentTransactionSchedule
  startedAt: Date
  lockToken: Date
}

const MAX_CAS_CLAIM_ATTEMPTS = 5

export class PluggyInvestmentTransactionScheduleRep {
  private readonly model: ModelStatic<Model<PluggyInvestmentTransactionScheduleRow>>
  private readonly connection: Sequelize
  private readonly getTransaction: GetTransaction

  constructor(params: AppContainer) {
    this.model = params.db.models.pluggyInvestmentTransactionSchedule
    const connection = params.db.connections[DB_NAMES.MAIN]
    if (!connection) {
      throw new Error(`conexão "${DB_NAMES.MAIN}" não registrada em db.connections`)
    }
    this.connection = connection
    this.getTransaction = params.getTransaction
  }

  // Idempotente por `(item_id, investment_id)`. Quando já existe e está `INACTIVE` (ex.: vínculo
  // recadastrado após remoção de credencial), reativa para `PENDING` em `next_page = 1`. Nos demais
  // estados preserva agenda/estado e apenas atualiza `source_updated_at` monotonicamente.
  async registerIfMissing(
    input: RegisterInvestmentScheduleInput,
  ): Promise<{ schedule: PluggyInvestmentTransactionSchedule; created: boolean }> {
    const dbNow = await this.readDbNow()
    const initialNextRunAt = new Date(dbNow.getTime() + input.delayMs)
    const draft = PluggyInvestmentTransactionSchedule.create({
      itemId: input.itemId,
      investmentId: input.investmentId,
      nextRunAt: initialNextRunAt,
      ...(input.sourceUpdatedAt !== undefined ? { sourceUpdatedAt: input.sourceUpdatedAt } : {}),
    })

    const options = this.transactionOptions()
    const [row, created] = await this.model.findOrCreate({
      where: {
        item_id: draft.getItemId(),
        investment_id: draft.getInvestmentId(),
      },
      defaults: {
        item_id: draft.getItemId(),
        investment_id: draft.getInvestmentId(),
        state: draft.getState(),
        next_page: draft.getNextPage(),
        next_run_at: draft.getNextRunAt(),
        last_synced_at: null,
        source_updated_at: draft.getSourceUpdatedAt() ?? null,
        attempts: draft.getAttempts(),
        last_error: null,
        created_at: dbNow,
        updated_at: dbNow,
      } as PluggyInvestmentTransactionScheduleRow,
      ...options,
    })

    if (created) {
      return { schedule: toEntity(row.get({ plain: true })), created: true }
    }

    const current = row.get({ plain: true })
    const nextSourceUpdatedAt = pickMonotonicDate(current.source_updated_at, input.sourceUpdatedAt)

    if (current.state === 'INACTIVE') {
      await row.update(
        {
          state: 'PENDING',
          next_page: 1,
          next_run_at: initialNextRunAt,
          attempts: 0,
          last_error: null,
          source_updated_at: nextSourceUpdatedAt,
          updated_at: dbNow,
        } as Partial<PluggyInvestmentTransactionScheduleRow>,
        options,
      )
      return { schedule: toEntity(row.get({ plain: true })), created: false }
    }

    if (
      nextSourceUpdatedAt !== null &&
      (current.source_updated_at === null || nextSourceUpdatedAt.getTime() > current.source_updated_at.getTime())
    ) {
      await row.update(
        {
          source_updated_at: nextSourceUpdatedAt,
          updated_at: dbNow,
        } as Partial<PluggyInvestmentTransactionScheduleRow>,
        options,
      )
    }

    return { schedule: toEntity(row.get({ plain: true })), created: false }
  }

  // Claim atômico em 2 passos com CAS sobre `(id, state, next_run_at)`.
  // As duas variantes de query (`preferNew = true` e `preferNew = false`) evitam `CASE WHEN` no
  // `ORDER BY` para aproveitar os índices dedicados no MySQL 8.4.
  async claimNextDue(options: ClaimNextDueScheduleOptions): Promise<ClaimedInvestmentScheduleResult | undefined> {
    const excludeIds = options.excludeIds ?? []

    for (let attempt = 0; attempt < MAX_CAS_CLAIM_ATTEMPTS; attempt++) {
      const candidate = await this.findNextDueCandidate(options.preferNew, excludeIds)
      if (!candidate) {
        return undefined
      }

      const dbNow = await this.readDbNow()
      const lockToken = new Date(dbNow.getTime() + options.lockDurationMs)
      const [claimed] = await this.model.update(
        {
          state: 'RUNNING',
          next_run_at: lockToken,
          updated_at: dbNow,
        } as Partial<PluggyInvestmentTransactionScheduleRow>,
        {
          where: {
            id: candidate.id,
            state: candidate.state,
            next_run_at: candidate.next_run_at,
          },
          ...this.transactionOptions(),
        },
      )

      if (claimed === 0) {
        continue
      }

      const updatedRow = await this.model.findByPk(candidate.id, this.transactionOptions())
      if (!updatedRow) {
        return undefined
      }
      return {
        schedule: toEntity(updatedRow.get({ plain: true })),
        startedAt: dbNow,
        lockToken,
      }
    }

    return undefined
  }

  async isLockStillValid(id: number, lockToken: Date): Promise<boolean> {
    const row = await this.model.findByPk(id, this.transactionOptions())
    if (!row) {
      return false
    }
    const dbNow = await this.readDbNow()
    const current = row.get({ plain: true })
    return (
      current.state === 'RUNNING' &&
      current.next_run_at.getTime() === lockToken.getTime() &&
      current.next_run_at.getTime() > dbNow.getTime()
    )
  }

  // Trava a linha por PK (`FOR UPDATE`) e SÓ DEPOIS consulta `NOW(3)` em instrução separada na mesma
  // transação — evita que `NOW(3)` seja avaliado antes da espera pelo lock.
  async assertActiveLock(id: number, lockToken: Date): Promise<PluggyInvestmentTransactionSchedule> {
    const transactionOptions = this.transactionOptions()
    const rows = await this.connection.query<PluggyInvestmentTransactionScheduleRow>(
      `SELECT * FROM \`${String(this.model.getTableName())}\` WHERE id = :id FOR UPDATE`,
      {
        replacements: { id },
        type: QueryTypes.SELECT,
        ...transactionOptions,
      },
    )
    const row = rows[0]
    if (!row) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST', { scheduleId: id })
    }

    const dbNow = await this.readDbNow()
    const nextRunAt = toDate(row.next_run_at)
    if (
      row.state !== 'RUNNING' ||
      nextRunAt.getTime() !== lockToken.getTime() ||
      nextRunAt.getTime() <= dbNow.getTime()
    ) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST', {
        scheduleId: id,
        state: row.state,
      })
    }

    return toEntity({
      ...row,
      next_run_at: nextRunAt,
      last_synced_at: row.last_synced_at ? toDate(row.last_synced_at) : null,
      source_updated_at: row.source_updated_at ? toDate(row.source_updated_at) : null,
      created_at: toDate(row.created_at),
      updated_at: toDate(row.updated_at),
    })
  }

  async markPageCompleted(id: number, lockToken: Date, nextPage: number): Promise<void> {
    const locked = await this.assertActiveLock(id, lockToken)
    const advanced = locked.advancePage(nextPage)
    const dbNow = await this.readDbNow()

    await this.model.update(
      {
        next_page: advanced.getNextPage(),
        updated_at: dbNow,
      } as Partial<PluggyInvestmentTransactionScheduleRow>,
      {
        where: { id: locked.requireId(), state: 'RUNNING', next_run_at: lockToken },
        ...this.transactionOptions(),
      },
    )
  }

  async markDone(
    id: number,
    lockToken: Date,
    startedAt: Date,
    resyncIntervalMs: number,
    advanceLastSyncedAt: boolean,
  ): Promise<void> {
    const locked = await this.assertActiveLock(id, lockToken)
    const dbNow = await this.readDbNow()
    const completed = locked.completeExecution(startedAt, dbNow, resyncIntervalMs, advanceLastSyncedAt)

    await this.model.update(
      {
        state: completed.getState(),
        next_page: completed.getNextPage(),
        next_run_at: completed.getNextRunAt(),
        last_synced_at: completed.getLastSyncedAt() ?? null,
        attempts: completed.getAttempts(),
        last_error: null,
        updated_at: dbNow,
      } as Partial<PluggyInvestmentTransactionScheduleRow>,
      {
        where: { id: locked.requireId(), state: 'RUNNING', next_run_at: lockToken },
        ...this.transactionOptions(),
      },
    )
  }

  async markFailed(
    id: number,
    lockToken: Date,
    retryDelayMs: number,
    errorSummary: string,
    resetPage = false,
  ): Promise<void> {
    const locked = await this.assertActiveLock(id, lockToken)
    const dbNow = await this.readDbNow()
    const failed = locked.failExecution(dbNow, retryDelayMs, errorSummary, resetPage)

    await this.model.update(
      {
        state: failed.getState(),
        next_page: failed.getNextPage(),
        next_run_at: failed.getNextRunAt(),
        attempts: failed.getAttempts(),
        last_error: failed.getLastError() ?? null,
        updated_at: dbNow,
      } as Partial<PluggyInvestmentTransactionScheduleRow>,
      {
        where: { id: locked.requireId(), state: 'RUNNING', next_run_at: lockToken },
        ...this.transactionOptions(),
      },
    )
  }

  async markInactiveByItemId(itemId: string): Promise<number> {
    const dbNow = await this.readDbNow()
    const [updated] = await this.model.update(
      { state: 'INACTIVE', updated_at: dbNow } as Partial<PluggyInvestmentTransactionScheduleRow>,
      {
        where: { item_id: itemId, state: { [Op.ne]: 'INACTIVE' } },
        ...this.transactionOptions(),
      },
    )
    return updated
  }

  private async findNextDueCandidate(
    preferNew: boolean,
    excludeIds: number[],
  ): Promise<PluggyInvestmentTransactionScheduleRow | undefined> {
    const excludeClause = excludeIds.length > 0 ? 'AND id NOT IN (:excludeIds)' : ''
    const tableName = String(this.model.getTableName())
    const sql = preferNew
      ? `SELECT * FROM \`${tableName}\`
         WHERE state = 'PENDING' AND last_synced_at IS NULL AND next_run_at <= NOW(3) ${excludeClause}
         ORDER BY next_run_at ASC, id ASC
         LIMIT 1`
      : `SELECT * FROM \`${tableName}\`
         WHERE state IN (:runnableStates) AND next_run_at <= NOW(3) ${excludeClause}
         ORDER BY next_run_at ASC, id ASC
         LIMIT 1`

    const rows = await this.connection.query<PluggyInvestmentTransactionScheduleRow>(sql, {
      replacements: {
        runnableStates: [...RUNNABLE_INVESTMENT_TRANSACTION_SCHEDULE_STATES],
        ...(excludeIds.length > 0 ? { excludeIds } : {}),
      },
      type: QueryTypes.SELECT,
      ...this.transactionOptions(),
    })

    const row = rows[0]
    if (!row) {
      return undefined
    }
    return {
      ...row,
      next_run_at: toDate(row.next_run_at),
      last_synced_at: row.last_synced_at ? toDate(row.last_synced_at) : null,
      source_updated_at: row.source_updated_at ? toDate(row.source_updated_at) : null,
      created_at: toDate(row.created_at),
      updated_at: toDate(row.updated_at),
    }
  }

  private async readDbNow(): Promise<Date> {
    const rows = await this.connection.query<{ dbNow: Date | string }>('SELECT NOW(3) AS dbNow', {
      type: QueryTypes.SELECT,
      ...this.transactionOptions(),
    })
    const raw = rows[0]?.dbNow
    if (raw === undefined) {
      throw new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_DB_CLOCK_UNAVAILABLE')
    }
    return toDate(raw)
  }

  private transactionOptions(): { transaction?: NonNullable<ReturnType<GetTransaction>> } {
    const transaction = this.getTransaction(DB_NAMES.MAIN)
    return transaction ? { transaction } : {}
  }
}

export function toEntity(row: PluggyInvestmentTransactionScheduleRow): PluggyInvestmentTransactionSchedule {
  return PluggyInvestmentTransactionSchedule.reconstitute({
    id: Number(row.id),
    itemId: row.item_id,
    investmentId: row.investment_id,
    state: row.state,
    nextPage: Number(row.next_page),
    nextRunAt: toDate(row.next_run_at),
    attempts: Number(row.attempts),
    ...(row.last_synced_at !== null ? { lastSyncedAt: toDate(row.last_synced_at) } : {}),
    ...(row.source_updated_at !== null ? { sourceUpdatedAt: toDate(row.source_updated_at) } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
  })
}

function pickMonotonicDate(current: Date | null, incoming: Date | undefined): Date | null {
  if (incoming === undefined) {
    return current
  }
  if (current === null || incoming.getTime() > current.getTime()) {
    return incoming
  }
  return current
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}
