import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Sequelize, type Transaction } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import DiscoverPluggyInvestmentScheduleImpl from '../../../../src/adapters/gateways/pluggy-investment-schedule/discover-pluggy-investment-schedule.impl.js'
import { PluggyInvestmentsGateway } from '../../../../src/adapters/gateways/pluggy-investments.gateway.js'
import { PluggyCredentialItemRep } from '../../../../src/adapters/repositories/pluggy-credential-item.rep.js'
import { PluggyCredentialRep } from '../../../../src/adapters/repositories/pluggy-credential.rep.js'
import { PluggyInvestmentTransactionScheduleRep } from '../../../../src/adapters/repositories/pluggy-investment-transaction-schedule.rep.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { createDatabaseConnection } from '../../../../src/infra/db/database.js'
import { DB_NAMES } from '../../../../src/infra/db/models.js'
import { definePluggyCredentialItemModel } from '../../../../src/infra/db/models/pluggy-credential-item-model.js'
import { definePluggyCredentialModel } from '../../../../src/infra/db/models/pluggy-credential-model.js'
import { definePluggyInvestmentTransactionScheduleModel } from '../../../../src/infra/db/models/pluggy-investment-transaction-schedule-model.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const scheduleMigration = require('../../../../src/infra/db/migrations/20261206070000-criar-radar-pluggy-investment-transaction-schedules.cjs') as {
  up: (qi: unknown, seq: typeof Sequelize) => Promise<void>
}

describe('DiscoverPluggyInvestmentScheduleImpl (MySQL)', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const credentialModel = definePluggyCredentialModel(sequelize)
  const credentialItemModel = definePluggyCredentialItemModel(sequelize)
  const scheduleModel = definePluggyInvestmentTransactionScheduleModel(sequelize)

  let currentTx: Transaction | null = null
  const db = {
    Sequelize,
    connections: { [DB_NAMES.MAIN]: sequelize },
    models: {
      pluggyCredential: credentialModel,
      pluggyCredentialItem: credentialItemModel,
      pluggyInvestmentTransactionSchedule: scheduleModel,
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

  const impl = new DiscoverPluggyInvestmentScheduleImpl({
    ...container,
    pluggyCredentialItemRep: credentialItemRep,
    pluggyInvestmentTransactionScheduleRep: scheduleRep,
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
  })

  afterEach(async () => {
    currentTx = null
    while (itemIds.length > 0) {
      const id = itemIds.pop()!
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

  it('cadastra agendas sob vínculo ativo e não grava quando o vínculo se torna inativo antes do commit', async () => {
    const clientId = randomUUID()
    const itemId = randomUUID()
    clientIds.push(clientId)
    itemIds.push(itemId)

    const cred = await credentialRep.create({ personId: 1, clientId, clientSecret: 'sec' })
    await credentialItemRep.linkItem(cred.requireId(), itemId)

    const ok = await impl.registerDiscoveredInvestments(
      itemId,
      [
        { investmentId: 'inv-1', updatedAt: new Date('2026-12-05T10:00:00.000Z') },
        { investmentId: 'inv-2', updatedAt: undefined },
      ],
      180_000,
    )
    expect(ok).toEqual({ created: 2, itemActive: true })
    expect(await scheduleModel.count({ where: { item_id: itemId } })).toBe(2)

    // Inativa o vínculo e tenta registrar inv-3: recusa por itemActive = false sem gravar.
    await credentialItemRep.markInactive(itemId, new Date())
    const skipped = await impl.registerDiscoveredInvestments(
      itemId,
      [{ investmentId: 'inv-3', updatedAt: undefined }],
      180_000,
    )
    expect(skipped).toEqual({ created: 0, itemActive: false })
    expect(await scheduleModel.count({ where: { item_id: itemId } })).toBe(2)
  })
})
