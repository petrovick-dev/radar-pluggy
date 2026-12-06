import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Decimal } from 'decimal.js'
import { Sequelize, type Transaction } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import DiscoverPluggyInvestmentScheduleImpl from '../../../../src/adapters/gateways/pluggy-investment-schedule/discover-pluggy-investment-schedule.impl.js'
import { PluggyInvestmentsGateway } from '../../../../src/adapters/gateways/pluggy-investments.gateway.js'
import { PluggyCredentialItemRep } from '../../../../src/adapters/repositories/pluggy-credential-item.rep.js'
import { PluggyCredentialRep } from '../../../../src/adapters/repositories/pluggy-credential.rep.js'
import { PluggyInvestmentTransactionScheduleRep } from '../../../../src/adapters/repositories/pluggy-investment-transaction-schedule.rep.js'
import { PluggyPositionRawRep } from '../../../../src/adapters/repositories/pluggy-position-raw.rep.js'
import { PluggyPositionSnapshotRep } from '../../../../src/adapters/repositories/pluggy-position-snapshot.rep.js'
import { PluggyPositionRep } from '../../../../src/adapters/repositories/pluggy-position.rep.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { createDatabaseConnection } from '../../../../src/infra/db/database.js'
import { DB_NAMES } from '../../../../src/infra/db/models.js'
import { definePluggyCredentialItemModel } from '../../../../src/infra/db/models/pluggy-credential-item-model.js'
import { definePluggyCredentialModel } from '../../../../src/infra/db/models/pluggy-credential-model.js'
import { definePluggyInvestmentTransactionScheduleModel } from '../../../../src/infra/db/models/pluggy-investment-transaction-schedule-model.js'
import { definePluggyPositionModel } from '../../../../src/infra/db/models/pluggy-position-model.js'
import { definePluggyPositionRawModel } from '../../../../src/infra/db/models/pluggy-position-raw-model.js'
import { definePluggyPositionSnapshotModel } from '../../../../src/infra/db/models/pluggy-position-snapshot-model.js'
import type { DiscoveredInvestment } from '../../../../src/interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.types.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const scheduleMigration = require('../../../../src/infra/db/migrations/20261206070000-criar-radar-pluggy-investment-transaction-schedules.cjs') as {
  up: (qi: unknown, seq: typeof Sequelize) => Promise<void>
}
const positionRawMigration = require('../../../../src/infra/db/migrations/20260906181200-criar-pluggy-connector-position-raw.cjs') as {
  up: (qi: unknown, seq: typeof Sequelize) => Promise<void>
}

function investmentDto(
  itemId: string,
  investmentId: string,
  overrides: Partial<DiscoveredInvestment> = {},
): DiscoveredInvestment {
  return {
    investmentId,
    itemId,
    type: 'EQUITY',
    subtype: 'STOCK',
    name: `Ativo ${investmentId}`,
    code: investmentId.toUpperCase(),
    isin: undefined,
    currencyCode: 'BRL',
    balance: new Decimal('1000.00'),
    quantity: new Decimal('10'),
    amountOriginal: new Decimal('900.00'),
    value: new Decimal('100.00'),
    amount: new Decimal('1000.00'),
    status: 'ACTIVE',
    institutionName: 'BTG',
    institutionNumber: undefined,
    quotaDate: new Date('2026-12-05T00:00:00.000Z'),
    updatedAt: new Date('2026-12-05T10:00:00.000Z'),
    issuerCnpj: undefined,
    number: undefined,
    amountWithdrawal: undefined,
    amountProfit: undefined,
    dueDate: undefined,
    issuer: undefined,
    issueDate: undefined,
    purchaseDate: undefined,
    rate: undefined,
    rateType: undefined,
    fixedAnnualRate: undefined,
    lastMonthRate: undefined,
    annualRate: undefined,
    lastTwelveMonthsRate: undefined,
    owner: undefined,
    metadata: undefined,
    raw: { id: investmentId, balance: 1000 },
    ...overrides,
  }
}

describe('DiscoverPluggyInvestmentScheduleImpl (MySQL)', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const credentialModel = definePluggyCredentialModel(sequelize)
  const credentialItemModel = definePluggyCredentialItemModel(sequelize)
  const scheduleModel = definePluggyInvestmentTransactionScheduleModel(sequelize)
  const positionModel = definePluggyPositionModel(sequelize)
  const positionSnapshotModel = definePluggyPositionSnapshotModel(sequelize)
  const positionRawModel = definePluggyPositionRawModel(sequelize)

  let currentTx: Transaction | null = null
  const db = {
    Sequelize,
    connections: { [DB_NAMES.MAIN]: sequelize },
    models: {
      pluggyCredential: credentialModel,
      pluggyCredentialItem: credentialItemModel,
      pluggyInvestmentTransactionSchedule: scheduleModel,
      pluggyPosition: positionModel,
      pluggyPositionSnapshot: positionSnapshotModel,
      pluggyPositionRaw: positionRawModel,
    },
  }
  const container = {
    db,
    logger: { addContext: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    getTransaction: () => currentTx,
    setTransaction: (_name: string, tx: Transaction | null) => {
      currentTx = tx
    },
    credentialEncryptionKey: randomBytes(32).toString('base64'),
    pluggyInvestmentsGateway: new PluggyInvestmentsGateway(),
    pluggyItemCredentialResolver: { clientFor: async () => ({}) },
  } as unknown as AppContainer

  const credentialRep = new PluggyCredentialRep(container)
  const credentialItemRep = new PluggyCredentialItemRep(container)
  const scheduleRep = new PluggyInvestmentTransactionScheduleRep(container)
  const positionRep = new PluggyPositionRep(container)
  const positionSnapshotRep = new PluggyPositionSnapshotRep(container)
  const positionRawRep = new PluggyPositionRawRep(container)

  const impl = new DiscoverPluggyInvestmentScheduleImpl({
    ...container,
    pluggyCredentialItemRep: credentialItemRep,
    pluggyInvestmentTransactionScheduleRep: scheduleRep,
    pluggyPositionRep: positionRep,
    pluggyPositionSnapshotRep: positionSnapshotRep,
    pluggyPositionRawRep: positionRawRep,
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
    if (!tables.includes('radar_pluggy_position_raw')) {
      try {
        await positionRawMigration.up(qi, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
  })

  afterEach(async () => {
    currentTx = null
    while (itemIds.length > 0) {
      const id = itemIds.pop()!
      await positionRawModel.destroy({ where: { item_id: id } })
      await positionSnapshotModel.destroy({ where: { item_id: id } })
      await positionModel.destroy({ where: { item_id: id } })
      await scheduleModel.destroy({ where: { item_id: id } })
      await credentialItemModel.destroy({ where: { item_id: id } })
    }
    while (clientIds.length > 0) {
      await credentialModel.destroy({ where: { client_id: clientIds.pop() } })
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('grava posições (com zerados), snapshots e agendas sob vínculo ativo sem duplicar raw quando inalterado', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)

    const firstBatch = [
      investmentDto(itemId, 'inv-1', { code: 'PETR4', quantity: new Decimal('10') }),
      investmentDto(itemId, 'inv-2', {
        code: 'MALL11',
        status: 'TOTAL_WITHDRAWAL',
        balance: new Decimal('0'),
        quantity: new Decimal('0'),
        updatedAt: undefined,
      }),
    ]

    const ok = await impl.registerDiscoveredInvestments(itemId, firstBatch, 180_000)
    expect(ok).toEqual({ created: 2, itemActive: true })
    expect(await scheduleModel.count({ where: { item_id: itemId } })).toBe(2)
    expect(await positionModel.count({ where: { item_id: itemId } })).toBe(2)
    expect(await positionSnapshotModel.count({ where: { item_id: itemId } })).toBe(2)
    expect(await positionRawModel.count({ where: { item_id: itemId } })).toBe(2)

    // Mesma fotografia: não cria agendas novas nem duplica raw nem snapshots.
    const unchanged = await impl.registerDiscoveredInvestments(itemId, firstBatch, 180_000)
    expect(unchanged).toEqual({ created: 0, itemActive: true })
    expect(await positionRawModel.count({ where: { item_id: itemId } })).toBe(2)
    expect(await positionSnapshotModel.count({ where: { item_id: itemId } })).toBe(2)

    // Mudança de quantidade em inv-1 e remoção de inv-2 da lista da Pluggy: grava 1 novo raw e reconcilia inv-2.
    const changed = await impl.registerDiscoveredInvestments(
      itemId,
      [investmentDto(itemId, 'inv-1', { code: 'PETR4', quantity: new Decimal('15'), raw: { id: 'inv-1', qty: 15 } })],
      180_000,
    )
    expect(changed).toEqual({ created: 0, itemActive: true })
    expect(await positionRawModel.count({ where: { item_id: itemId } })).toBe(3)
    expect(await positionModel.count({ where: { item_id: itemId } })).toBe(1)

    // Inativa o vínculo e tenta registrar inv-3: recusa por itemActive = false sem gravar nada novo.
    await credentialItemRep.markInactive(itemId, new Date())
    const skipped = await impl.registerDiscoveredInvestments(
      itemId,
      [investmentDto(itemId, 'inv-3', { code: 'ITSA4', updatedAt: undefined })],
      180_000,
    )
    expect(skipped).toEqual({ created: 0, itemActive: false })
    expect(await scheduleModel.count({ where: { item_id: itemId } })).toBe(2)
    expect(await positionModel.count({ where: { item_id: itemId } })).toBe(1)
  })
})
