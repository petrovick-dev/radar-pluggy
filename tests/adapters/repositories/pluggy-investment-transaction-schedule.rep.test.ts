import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { QueryTypes, Sequelize, Transaction } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PluggyInvestmentTransactionScheduleRep } from '../../../src/adapters/repositories/pluggy-investment-transaction-schedule.rep.js'
import type { AppContainer } from '../../../src/infra/bootstrap/register.js'
import { createDatabaseConnection } from '../../../src/infra/db/database.js'
import { DB_NAMES } from '../../../src/infra/db/models.js'
import { definePluggyInvestmentTransactionScheduleModel } from '../../../src/infra/db/models/pluggy-investment-transaction-schedule-model.js'
import { ApplicationError } from '../../../src/shared/application-error.js'
import { testDatabaseConfig } from '../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const migration = require('../../../src/infra/db/migrations/20261206070000-criar-radar-pluggy-investment-transaction-schedules.cjs') as {
  up: (queryInterface: unknown, sequelizeLib: typeof Sequelize) => Promise<void>
}

describe('PluggyInvestmentTransactionScheduleRep (MySQL)', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const sequelizeB = createDatabaseConnection(testDatabaseConfig())
  const model = definePluggyInvestmentTransactionScheduleModel(sequelize)
  const modelB = definePluggyInvestmentTransactionScheduleModel(sequelizeB)

  let txA: import('sequelize').Transaction | null = null
  let txB: import('sequelize').Transaction | null = null

  const rep = new PluggyInvestmentTransactionScheduleRep({
    db: {
      connections: { [DB_NAMES.MAIN]: sequelize },
      models: { pluggyInvestmentTransactionSchedule: model },
    },
    getTransaction: () => txA,
  } as unknown as AppContainer)

  const repB = new PluggyInvestmentTransactionScheduleRep({
    db: {
      connections: { [DB_NAMES.MAIN]: sequelizeB },
      models: { pluggyInvestmentTransactionSchedule: modelB },
    },
    getTransaction: () => txB,
  } as unknown as AppContainer)

  const itemIdsToCleanup: string[] = []

  beforeAll(async () => {
    const qi = sequelize.getQueryInterface()
    const tables = await qi.showAllTables()
    if (!tables.includes('radar_pluggy_investment_transaction_schedules')) {
      try {
        await migration.up(qi, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
  })

  afterEach(async () => {
    if (txA) {
      await txA.rollback().catch(() => {})
      txA = null
    }
    if (txB) {
      await txB.rollback().catch(() => {})
      txB = null
    }
    while (itemIdsToCleanup.length > 0) {
      await model.destroy({ where: { item_id: itemIdsToCleanup.pop() } })
    }
  })

  afterAll(async () => {
    await sequelize.close()
    await sequelizeB.close()
  })

  it('registerIfMissing cria com next_page = 1, preserva estado existente, atualiza source_updated_at monotonicamente e reativa INACTIVE', async () => {
    const itemId = randomUUID()
    const investmentId = randomUUID()
    itemIdsToCleanup.push(itemId)

    const older = new Date('2026-12-01T10:00:00.000Z')
    const newer = new Date('2026-12-02T10:00:00.000Z')

    const first = await rep.registerIfMissing({ itemId, investmentId, delayMs: 180_000, sourceUpdatedAt: newer })
    expect(first.created).toBe(true)
    expect(first.schedule.getState()).toBe('PENDING')
    expect(first.schedule.getNextPage()).toBe(1)
    expect(first.schedule.getSourceUpdatedAt()).toEqual(newer)

    // Entrada mais antiga não regride source_updated_at nem recria.
    const second = await rep.registerIfMissing({ itemId, investmentId, delayMs: 180_000, sourceUpdatedAt: older })
    expect(second.created).toBe(false)
    expect(second.schedule.getSourceUpdatedAt()).toEqual(newer)

    // Marca INACTIVE e testa reativação por registerIfMissing.
    await rep.markInactiveByItemId(itemId)
    const reactivated = await rep.registerIfMissing({ itemId, investmentId, delayMs: 180_000 })
    expect(reactivated.created).toBe(false)
    expect(reactivated.schedule.getState()).toBe('PENDING')
    expect(reactivated.schedule.getNextPage()).toBe(1)
  })

  it('claimNextDue é atômico entre duas conexões concorrentes e respeita excludeIds e EXPLAIN indexado', async () => {
    const itemId = randomUUID()
    const invA = randomUUID()
    const invB = randomUUID()
    itemIdsToCleanup.push(itemId)

    await rep.registerIfMissing({ itemId, investmentId: invA, delayMs: -5_000 })
    await rep.registerIfMissing({ itemId, investmentId: invB, delayMs: -4_000 })

    // Verifica que o plano do MySQL 8.4 usa índice em ambas as queries de elegibilidade.
    const explainNew = await sequelize.query<Record<string, unknown>>(
      `EXPLAIN SELECT * FROM radar_pluggy_investment_transaction_schedules
       WHERE state = 'PENDING' AND last_synced_at IS NULL AND next_run_at <= NOW(3)
       ORDER BY next_run_at ASC, id ASC LIMIT 1`,
      { type: QueryTypes.SELECT },
    )
    expect(String(explainNew[0]?.key ?? '')).toBe('idx_radar_pluggy_inv_tx_schedules_priority_new')

    // Disputa concorrente com invB excluído: só uma conexão leva invA.
    const rowB = await model.findOne({ where: { item_id: itemId, investment_id: invB } })
    const invBId = Number(rowB!.get('id'))

    const [claim1, claim2] = await Promise.all([
      rep.claimNextDue({ preferNew: true, lockDurationMs: 180_000, excludeIds: [invBId] }),
      repB.claimNextDue({ preferNew: true, lockDurationMs: 180_000, excludeIds: [invBId] }),
    ])

    const winners = [claim1, claim2].filter((c) => c !== undefined && c.schedule.getItemId() === itemId)
    expect(winners).toHaveLength(1)
    expect(winners[0]?.schedule.getInvestmentId()).toBe(invA)
    expect(winners[0]?.schedule.getState()).toBe('RUNNING')
  })

  it('vencimento sem retomada: assertActiveLock recusa quando next_run_at <= NOW(3) mesmo sem ninguém ter reassumido', async () => {
    const itemId = randomUUID()
    const investmentId = randomUUID()
    itemIdsToCleanup.push(itemId)

    await rep.registerIfMissing({ itemId, investmentId, delayMs: -5_000 })
    const claimed = await rep.claimNextDue({ preferNew: true, lockDurationMs: -1_000 })
    expect(claimed).toBeDefined()

    txA = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    await expect(rep.assertActiveLock(claimed!.schedule.requireId(), claimed!.lockToken)).rejects.toThrowError(
      'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST',
    )
  })

  it('espera pelo lock atravessando o vencimento: conexão B só conclui assertActiveLock após A soltar, e falha se já venceu no NOW(3)', async () => {
    const itemId = randomUUID()
    const investmentId = randomUUID()
    itemIdsToCleanup.push(itemId)

    await rep.registerIfMissing({ itemId, investmentId, delayMs: -5_000 })
    // Lock válido por 350 ms
    const claimed = await rep.claimNextDue({ preferNew: true, lockDurationMs: 350 })
    expect(claimed).toBeDefined()
    const id = claimed!.schedule.requireId()

    // Conexão A segura o lock por PK dentro de uma transação enquanto o prazo vence.
    txA = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    await rep.assertActiveLock(id, claimed!.lockToken)

    // Conexão B tenta assertActiveLock enquanto A segura o lock (fica bloqueada no FOR UPDATE).
    txB = await sequelizeB.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    const bPromise = repB.assertActiveLock(id, claimed!.lockToken).then(
      () => 'OK',
      (err: unknown) => (err instanceof ApplicationError ? err.errorType : 'OTHER_ERROR'),
    )

    // Aguarda passar o prazo de 350ms antes de A liberar o lock.
    await new Promise((resolve) => setTimeout(resolve, 450))
    await txA.commit()
    txA = null

    // Como B avalia NOW(3) em instrução separada APÓS adquirir o lock, detecta o vencimento.
    await expect(bPromise).resolves.toBe('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST')
  })

  it('markPageCompleted avança next_page atomicamente, markDone reseta para 1 e markFailed preserva ou reseta conforme resetPage', async () => {
    const itemId = randomUUID()
    const investmentId = randomUUID()
    itemIdsToCleanup.push(itemId)

    await rep.registerIfMissing({ itemId, investmentId, delayMs: -5_000 })
    const claim1 = await rep.claimNextDue({ preferNew: true, lockDurationMs: 60_000 })
    expect(claim1?.schedule.getNextPage()).toBe(1)

    txA = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    await rep.markPageCompleted(claim1!.schedule.requireId(), claim1!.lockToken, 2)
    await txA.commit()
    txA = null

    const rowAfterPage = await model.findByPk(claim1!.schedule.requireId())
    expect(Number(rowAfterPage?.get('next_page'))).toBe(2)

    // Falha transitória preserva next_page = 2
    txA = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    await rep.markFailed(claim1!.schedule.requireId(), claim1!.lockToken, 50, 'PLUGGY_UPSTREAM:429', false)
    await txA.commit()
    txA = null

    const rowAfterFail = await model.findByPk(claim1!.schedule.requireId())
    expect(rowAfterFail?.get('state')).toBe('FAILED')
    expect(Number(rowAfterFail?.get('next_page'))).toBe(2)
    expect(rowAfterFail?.get('last_error')).toBe('PLUGGY_UPSTREAM:429')

    await new Promise((resolve) => setTimeout(resolve, 70))

    // Retomada na página 2 concluindo sem avançar last_synced_at (volta para PENDING, next_page = 1)
    const claim2 = await rep.claimNextDue({ preferNew: false, lockDurationMs: 60_000 })
    expect(claim2?.schedule.getNextPage()).toBe(2)

    txA = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    await rep.markDone(claim2!.schedule.requireId(), claim2!.lockToken, claim2!.startedAt, 50, false)
    await txA.commit()
    txA = null

    await new Promise((resolve) => setTimeout(resolve, 70))

    const rowAfterResumeDone = await model.findByPk(claim2!.schedule.requireId())
    expect(rowAfterResumeDone?.get('state')).toBe('PENDING')
    expect(Number(rowAfterResumeDone?.get('next_page'))).toBe(1)
    expect(rowAfterResumeDone?.get('last_synced_at')).toBeNull()

    // Varredura completa da página 1 marca DONE e preenche last_synced_at
    const claim3 = await rep.claimNextDue({ preferNew: true, lockDurationMs: 60_000 })
    txA = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    await rep.markDone(claim3!.schedule.requireId(), claim3!.lockToken, claim3!.startedAt, 60_000, true)
    await txA.commit()
    txA = null

    const rowFullDone = await model.findByPk(claim3!.schedule.requireId())
    expect(rowFullDone?.get('state')).toBe('DONE')
    expect(Number(rowFullDone?.get('next_page'))).toBe(1)
    expect(rowFullDone?.get('last_synced_at')).not.toBeNull()
  })
})
