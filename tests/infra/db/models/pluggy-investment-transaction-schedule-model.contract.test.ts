import { createRequire } from 'node:module'
import { Sequelize, type QueryInterface } from 'sequelize'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { INVESTMENT_TRANSACTION_SCHEDULE_STATES } from '../../../../src/entities/pluggy-investment-transaction-schedule.js'
import { definePluggyInvestmentTransactionScheduleModel } from '../../../../src/infra/db/models/pluggy-investment-transaction-schedule-model.js'
import { createDatabaseConnection } from '../../../../src/infra/db/database.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const migration = require('../../../../src/infra/db/migrations/20261206070000-criar-radar-pluggy-investment-transaction-schedules.cjs') as {
  up: (queryInterface: QueryInterface, sequelizeLib: typeof Sequelize) => Promise<void>
  down: (queryInterface: QueryInterface, sequelizeLib: typeof Sequelize) => Promise<void>
}

function createProxyQueryInterface(qi: QueryInterface, targetName: string, substituteName: string): QueryInterface {
  return new Proxy(qi, {
    get(target, prop, receiver) {
      const orig = Reflect.get(target, prop, receiver)
      if (typeof orig === 'function') {
        return (...args: unknown[]) => {
          const mappedArgs = args.map((arg) => (arg === targetName ? substituteName : arg))
          return orig.apply(target, mappedArgs)
        }
      }
      return orig
    },
  })
}

describe('contrato: model factory de radar_pluggy_investment_transaction_schedules vs. migration real', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const queryInterface = sequelize.getQueryInterface()

  beforeAll(async () => {
    const tables = await queryInterface.showAllTables()
    if (!tables.includes('radar_pluggy_investment_transaction_schedules')) {
      try {
        await migration.up(queryInterface, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('toda coluna da migration real tem uma coluna correspondente no model, e vice-versa', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_investment_transaction_schedules')
    const model = definePluggyInvestmentTransactionScheduleModel(sequelize)

    expect(Object.keys(model.getAttributes()).sort()).toEqual(Object.keys(realColumns).sort())
  })

  it('allowNull do model bate com o allowNull real de cada coluna', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_investment_transaction_schedules')
    const model = definePluggyInvestmentTransactionScheduleModel(sequelize)
    const attributes: Record<string, { allowNull?: boolean } | undefined> = model.getAttributes()

    for (const [column, definition] of Object.entries(realColumns)) {
      const attribute = attributes[column]
      expect(attribute, `coluna ${column} existe na migration mas não no model`).toBeDefined()
      expect(attribute?.allowNull, `allowNull de ${column} diverge entre model e migration`).toBe(
        definition.allowNull,
      )
    }
  })

  it('comment da coluna state lista todos os valores de INVESTMENT_TRANSACTION_SCHEDULE_STATES e os índices existem', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_investment_transaction_schedules')
    const stateComment = realColumns.state?.comment ?? ''

    for (const state of INVESTMENT_TRANSACTION_SCHEDULE_STATES) {
      expect(stateComment).toMatch(new RegExp(`\\b${state}\\b`))
    }

    const indexes = (await queryInterface.showIndex(
      'radar_pluggy_investment_transaction_schedules',
    )) as Array<{ name: string }>
    const indexNames = indexes.map((idx) => idx.name)
    expect(indexNames).toContain('uq_radar_pluggy_inv_tx_schedules_item_investment')
    expect(indexNames).toContain('idx_radar_pluggy_inv_tx_schedules_priority_new')
    expect(indexNames).toContain('idx_radar_pluggy_inv_tx_schedules_due')
  })

  it('down da migration desfaz índices e remove a tabela', async () => {
    const testTableName = 'test_down_inv_tx_schedules'
    const tables = await queryInterface.showAllTables()
    if (tables.includes(testTableName)) {
      await queryInterface.dropTable(testTableName)
    }

    const proxyQI = createProxyQueryInterface(
      queryInterface,
      'radar_pluggy_investment_transaction_schedules',
      testTableName,
    )

    await migration.up(proxyQI, Sequelize)
    expect(await queryInterface.showAllTables()).toContain(testTableName)

    await migration.down(proxyQI, Sequelize)
    expect(await queryInterface.showAllTables()).not.toContain(testTableName)
  })
})
