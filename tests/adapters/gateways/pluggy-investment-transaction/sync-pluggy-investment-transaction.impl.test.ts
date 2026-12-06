import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Decimal } from 'decimal.js'
import { Sequelize, type Model, type Transaction } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import SyncPluggyInvestmentTransactionImpl from '../../../../src/adapters/gateways/pluggy-investment-transaction/sync-pluggy-investment-transaction.impl.js'
import { PluggyInvestmentTransactionsGateway } from '../../../../src/adapters/gateways/pluggy-investment-transactions.gateway.js'
import { PluggyCredentialItemRep } from '../../../../src/adapters/repositories/pluggy-credential-item.rep.js'
import { PluggyCredentialRep } from '../../../../src/adapters/repositories/pluggy-credential.rep.js'
import { PluggyInvestmentTransactionRawRep } from '../../../../src/adapters/repositories/pluggy-investment-transaction-raw.rep.js'
import { PluggyInvestmentTransactionScheduleRep } from '../../../../src/adapters/repositories/pluggy-investment-transaction-schedule.rep.js'
import { PluggyInvestmentTransactionRep } from '../../../../src/adapters/repositories/pluggy-investment-transaction.rep.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { DB_NAMES } from '../../../../src/infra/db/models.js'
import { definePluggyCredentialItemModel } from '../../../../src/infra/db/models/pluggy-credential-item-model.js'
import { definePluggyCredentialModel } from '../../../../src/infra/db/models/pluggy-credential-model.js'
import { definePluggyInvestmentTransactionModel } from '../../../../src/infra/db/models/pluggy-investment-transaction-model.js'
import { definePluggyInvestmentTransactionRawModel } from '../../../../src/infra/db/models/pluggy-investment-transaction-raw-model.js'
import {
  definePluggyInvestmentTransactionScheduleModel,
  type PluggyInvestmentTransactionScheduleRow,
} from '../../../../src/infra/db/models/pluggy-investment-transaction-schedule-model.js'
import { SyncPluggyInvestmentTransactionInteractor } from '../../../../src/interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.interactor.js'
import type { TransactionPageItem } from '../../../../src/interactors/pluggy-investment-transaction/sync/sync-pluggy-investment-transaction.types.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const scheduleMigration = require('../../../../src/infra/db/migrations/20261206070000-criar-radar-pluggy-investment-transaction-schedules.cjs') as {
  up: (qi: unknown, seq: typeof Sequelize) => Promise<void>
}
const rawMigration = require('../../../../src/infra/db/migrations/20260906181500-criar-pluggy-connector-investment-transaction-raw.cjs') as {
  up: (qi: unknown, seq: typeof Sequelize) => Promise<void>
}

function txDto(investmentId: string, transactionId: string, description = 'Compra'): TransactionPageItem {
  return {
    transactionId,
    investmentId,
    type: 'BUY',
    movementType: 'CREDIT',
    quantity: new Decimal('2'),
    value: new Decimal('50'),
    amount: new Decimal('100'),
    netAmount: new Decimal('100'),
    priceFactor: undefined,
    indexerPercentage: undefined,
    agreedRate: undefined,
    date: new Date('2026-12-01T00:00:00.000Z'),
    tradeDate: undefined,
    description,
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
    raw: { id: transactionId, description },
  }
}

describe('SyncPluggyInvestmentTransactionImpl (MySQL)', () => {
  const dbConfig = testDatabaseConfig()
  // Pool de 1 conexão fixa: garante que a `TEMPORARY TABLE` da agenda viva na mesma sessão MySQL
  // sem disputar `radar_pluggy_investment_transaction_schedules` nem metadata lock global.
  const sequelize = new Sequelize({
    dialect: 'mysql',
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    username: dbConfig.username,
    password: dbConfig.password,
    logging: false,
    dialectOptions: dbConfig.dialectOptions,
    pool: { max: 1, min: 1, idle: 60_000 },
  })
  const isolatedSchedulesTable = 'test_sync_pluggy_investment_transaction_schedules'
  const models = {
    pluggyCredential: definePluggyCredentialModel(sequelize),
    pluggyCredentialItem: definePluggyCredentialItemModel(sequelize),
    pluggyInvestmentTransactionSchedule: sequelize.define<Model<PluggyInvestmentTransactionScheduleRow>>(
      'TestSyncPluggyInvestmentTransactionSchedule',
      definePluggyInvestmentTransactionScheduleModel(sequelize).getAttributes(),
      { tableName: isolatedSchedulesTable, timestamps: false },
    ),
    pluggyInvestmentTransaction: definePluggyInvestmentTransactionModel(sequelize),
    pluggyInvestmentTransactionRaw: definePluggyInvestmentTransactionRawModel(sequelize),
  }

  let currentTx: Transaction | null = null
  const warnLogs: unknown[][] = []
  const fakeSdkClient = {
    fetchInvestmentTransactions: async () => ({ page: 1, total: 0, totalPages: 1, results: [] }),
  }

  const baseContainer = {
    db: { Sequelize, connections: { [DB_NAMES.MAIN]: sequelize }, models },
    logger: {
      addContext: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnLogs.push(args)
      },
      error: () => {},
    },
    getTransaction: () => currentTx,
    setTransaction: (_name: string, tx: Transaction | null) => {
      currentTx = tx
    },
    credentialEncryptionKey: randomBytes(32).toString('base64'),
    pluggyInvestmentTransactionsGateway: new PluggyInvestmentTransactionsGateway(),
    pluggyItemCredentialResolver: { clientFor: async () => fakeSdkClient },
  } as unknown as AppContainer

  const credentialRep = new PluggyCredentialRep(baseContainer)
  const credentialItemRep = new PluggyCredentialItemRep(baseContainer)
  const scheduleRep = new PluggyInvestmentTransactionScheduleRep(baseContainer)
  const txRep = new PluggyInvestmentTransactionRep(baseContainer)
  const txRawRep = new PluggyInvestmentTransactionRawRep(baseContainer)

  const impl = new SyncPluggyInvestmentTransactionImpl({
    ...baseContainer,
    pluggyCredentialRep: credentialRep,
    pluggyCredentialItemRep: credentialItemRep,
    pluggyInvestmentTransactionScheduleRep: scheduleRep,
    pluggyInvestmentTransactionRep: txRep,
    pluggyInvestmentTransactionRawRep: txRawRep,
  } as unknown as AppContainer)

  const clientIds: string[] = []
  const itemIds: string[] = []

  beforeAll(async () => {
    const qi = sequelize.getQueryInterface()
    const tables = await qi.showAllTables()
    if (!tables.includes('radar_pluggy_investment_transaction_schedules')) {
      try {
        await scheduleMigration.up(qi, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
    if (!tables.includes('radar_pluggy_investment_transaction_raw')) {
      try {
        await rawMigration.up(qi, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
    await sequelize.query(
      `CREATE TEMPORARY TABLE \`${isolatedSchedulesTable}\` LIKE \`radar_pluggy_investment_transaction_schedules\``,
    )
  })

  afterEach(async () => {
    currentTx = null
    warnLogs.length = 0
    while (itemIds.length > 0) {
      const id = itemIds.pop()!
      await models.pluggyInvestmentTransactionRaw.destroy({ where: { item_id: id } })
      await models.pluggyInvestmentTransaction.destroy({ where: { item_id: id } })
      await models.pluggyInvestmentTransactionSchedule.destroy({ where: { item_id: id } })
      await models.pluggyCredentialItem.destroy({ where: { item_id: id } })
    }
    while (clientIds.length > 0) {
      await models.pluggyCredential.destroy({ where: { client_id: clientIds.pop() } })
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('opera em insert-only: grava principal + raw só na transação nova e não sobrescreve correção existente', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    const invId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)

    // LoadPluggyHistory já havia salvo tx-1 com descrição corrigida.
    await txRep.save(txDto(invId, 'tx-1', 'Descrição Corrigida pelo Histórico') && { ...txDto(invId, 'tx-1', 'Descrição Corrigida pelo Histórico'), itemId })
    await scheduleRep.registerIfMissing({ itemId, investmentId: invId, delayMs: -5_000 })

    const claim = await impl.claimNextDueSchedule({ preferNew: true, lockDurationMs: 60_000, excludeIds: [] })
    expect(claim).toBeDefined()

    const commit = await impl.commitTransactionPage({
      scheduleId: claim!.scheduleId,
      itemId,
      investmentId: invId,
      lockToken: claim!.lockToken,
      startedAt: claim!.startedAt,
      startPage: 1,
      page: 1,
      totalPages: 1,
      scheduleDelayMs: 180_000,
      transactions: [txDto(invId, 'tx-1', 'Descrição Antiga'), txDto(invId, 'tx-2', 'Nova Transação')],
    })

    expect(commit).toEqual({ newTransactionsCreated: 1, itemActive: true })
    const saved = await txRep.findByInvestmentId(invId)
    expect(saved.find((t) => t.getTransactionId() === 'tx-1')?.getDescription()).toBe('Descrição Corrigida pelo Histórico')
    // Somente tx-2 recebeu linha de raw.
    expect(await models.pluggyInvestmentTransactionRaw.count({ where: { item_id: itemId } })).toBe(1)
  })

  it('rollback em perda de posse preserva next_page anterior e não grava transações nem raw', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    const invId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)
    await scheduleRep.registerIfMissing({ itemId, investmentId: invId, delayMs: -5_000 })

    const claim = await impl.claimNextDueSchedule({ preferNew: true, lockDurationMs: 60_000, excludeIds: [] })
    const staleToken = new Date(claim!.lockToken.getTime() + 1000)

    await expect(
      impl.commitTransactionPage({
        scheduleId: claim!.scheduleId,
        itemId,
        investmentId: invId,
        lockToken: staleToken,
        startedAt: claim!.startedAt,
        startPage: 1,
        page: 1,
        totalPages: 2,
        scheduleDelayMs: 180_000,
        transactions: [txDto(invId, 'tx-rollback')],
      }),
    ).rejects.toThrowError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_LOCK_LOST')

    expect(await models.pluggyInvestmentTransaction.count({ where: { item_id: itemId } })).toBe(0)
    expect(await models.pluggyInvestmentTransactionRaw.count({ where: { item_id: itemId } })).toBe(0)
    const row = await models.pluggyInvestmentTransactionSchedule.findByPk(claim!.scheduleId)
    expect(Number(row?.get('next_page'))).toBe(1)
  })

  it('item/deleted entre GET e commit não grava transações e inativa a agenda', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    const invId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)
    await scheduleRep.registerIfMissing({ itemId, investmentId: invId, delayMs: -5_000 })

    const claim = await impl.claimNextDueSchedule({ preferNew: true, lockDurationMs: 60_000, excludeIds: [] })
    // Vínculo é marcado inativo entre o GET e o commit.
    await credentialItemRep.markInactive(itemId, new Date())

    const commit = await impl.commitTransactionPage({
      scheduleId: claim!.scheduleId,
      itemId,
      investmentId: invId,
      lockToken: claim!.lockToken,
      startedAt: claim!.startedAt,
      startPage: 1,
      page: 1,
      totalPages: 1,
      scheduleDelayMs: 180_000,
      transactions: [txDto(invId, 'tx-should-not-save')],
    })

    expect(commit).toEqual({ newTransactionsCreated: 0, itemActive: false })
    await impl.deactivateItemSchedules(itemId)
    const row = await models.pluggyInvestmentTransactionSchedule.findByPk(claim!.scheduleId)
    expect(row?.get('state')).toBe('INACTIVE')
    expect(await models.pluggyInvestmentTransaction.count({ where: { item_id: itemId } })).toBe(0)
  })

  it('resposta vazia na página 1 conclui como DONE em todas as rodadas, mesmo já existindo last_synced_at e sem observation/consent locais', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    const invId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)
    await scheduleRep.registerIfMissing({ itemId, investmentId: invId, delayMs: -5_000 })

    fakeSdkClient.fetchInvestmentTransactions = (async () => ({
      page: 1,
      total: 0,
      totalPages: 0,
      results: [],
    })) as never

    const interactor = new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: impl,
    } as unknown as AppContainer)

    const run1 = await interactor.execute({ batchSize: 1, scheduleDelayMs: 60_000 })
    expect(run1.data?.schedulesProcessed).toBe(1)
    expect(run1.data?.schedulesFailed).toBe(0)

    const createdSchedule = await models.pluggyInvestmentTransactionSchedule.findOne({
      where: { item_id: itemId, investment_id: invId },
    })
    expect(createdSchedule?.get('state')).toBe('DONE')
    expect(createdSchedule?.get('last_synced_at')).not.toBeNull()

    await models.pluggyInvestmentTransactionSchedule.update(
      { next_run_at: new Date(Date.now() - 1000) },
      { where: { id: createdSchedule!.get('id') as number } },
    )

    const run2 = await interactor.execute({ batchSize: 1, scheduleDelayMs: 60_000 })
    expect(run2.data?.schedulesProcessed).toBe(1)
    expect(run2.data?.schedulesFailed).toBe(0)
    expect(warnLogs).toHaveLength(0)

    const afterRun2 = await models.pluggyInvestmentTransactionSchedule.findByPk(
      createdSchedule!.get('id') as number,
    )
    expect(afterRun2?.get('state')).toBe('DONE')
    expect(afterRun2?.get('last_error')).toBeNull()
  })

  it('retomada a partir de next_page > 1 com totalPages constante não avança last_synced_at e o ciclo seguinte captura item deslocado', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    const invId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)
    await scheduleRep.registerIfMissing({ itemId, investmentId: invId, delayMs: -5_000 })

    // Simula rodada 1 interrompida após gravar página 1 ([A, B]) com next_page = 2.
    const claim1 = await impl.claimNextDueSchedule({ preferNew: true, lockDurationMs: 60_000, excludeIds: [] })
    await impl.commitTransactionPage({
      scheduleId: claim1!.scheduleId,
      itemId,
      investmentId: invId,
      lockToken: claim1!.lockToken,
      startedAt: claim1!.startedAt,
      startPage: 1,
      page: 1,
      totalPages: 2,
      scheduleDelayMs: 30,
      transactions: [txDto(invId, 'A'), txDto(invId, 'B')],
    })

    // Libera next_run_at simulando próxima janela com listagem deslocada: C foi para pág 1 e só D veio na pág 2.
    await models.pluggyInvestmentTransactionSchedule.update(
      { next_run_at: new Date(Date.now() - 1000) },
      { where: { id: claim1!.scheduleId } },
    )

    let round = 1
    fakeSdkClient.fetchInvestmentTransactions = (async (_id: string, opts: { page: number }) => {
      if (round === 1 && opts.page === 2) {
        return { page: 2, total: 3, totalPages: 2, results: [{ id: 'D', type: 'BUY', date: '2026-12-01T00:00:00.000Z' }] }
      }
      return opts.page === 1
        ? {
            page: 1,
            total: 3,
            totalPages: 2,
            results: [
              { id: 'B', type: 'BUY', date: '2026-12-01T00:00:00.000Z' },
              { id: 'C', type: 'BUY', date: '2026-12-01T00:00:00.000Z' },
            ],
          }
        : { page: 2, total: 3, totalPages: 2, results: [{ id: 'D', type: 'BUY', date: '2026-12-01T00:00:00.000Z' }] }
    }) as never

    const interactor = new SyncPluggyInvestmentTransactionInteractor({
      syncPluggyInvestmentTransactionImpl: impl,
    } as unknown as AppContainer)

    // Rodada 2 (retomada da pág 2): grava D, reseta next_page = 1, estado volta PENDING e last_synced_at permanece NULL.
    const res2 = await interactor.execute({ batchSize: 1, scheduleDelayMs: 60_000 })
    expect(res2.data?.schedulesProcessed).toBe(1)
    expect(res2.data?.schedulesFailed).toBe(0)
    const rowAfterResume = await models.pluggyInvestmentTransactionSchedule.findByPk(claim1!.scheduleId)
    expect(rowAfterResume?.get('state')).toBe('PENDING')
    expect(Number(rowAfterResume?.get('next_page'))).toBe(1)
    expect(rowAfterResume?.get('last_synced_at')).toBeNull()

    // Rodada 3 (varredura completa da pág 1): agora captura C que havia deslocado para a página 1 e marca DONE!
    round = 2
    await models.pluggyInvestmentTransactionSchedule.update(
      { next_run_at: new Date(Date.now() - 1000) },
      { where: { id: claim1!.scheduleId } },
    )
    const res3 = await interactor.execute({ batchSize: 1, scheduleDelayMs: 60_000 })
    expect(res3.data?.schedulesProcessed).toBe(1)
    expect(res3.data?.schedulesFailed).toBe(0)
    expect(warnLogs).toHaveLength(0)

    const rowFinal = await models.pluggyInvestmentTransactionSchedule.findByPk(claim1!.scheduleId)
    expect(rowFinal?.get('state')).toBe('DONE')
    expect(rowFinal?.get('last_synced_at')).not.toBeNull()
    const allIds = (await txRep.findByInvestmentId(invId)).map((t) => t.getTransactionId()).sort()
    expect(allIds).toEqual(['A', 'B', 'C', 'D'])
  })
})
