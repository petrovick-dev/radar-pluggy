import { createRequire } from 'node:module'
import { Sequelize, type QueryInterface } from 'sequelize'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabaseConnection } from '../../../../src/infra/db/database.js'
import { definePluggyWebhookDeliveryRawModel } from '../../../../src/infra/db/models/pluggy-webhook-delivery-raw-model.js'
import {
  WEBHOOK_DELIVERY_REASONS,
  WEBHOOK_HMAC_STATUSES,
} from '../../../../src/interactors/pluggy-webhook/accept/accept-pluggy-webhook.types.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const migration = require('../../../../src/infra/db/migrations/20261205100000-criar-radar-pluggy-webhook-delivery-raw.cjs') as {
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
          return (orig as (...fnArgs: unknown[]) => unknown).apply(target, mappedArgs)
        }
      }
      return orig
    },
  })
}

describe('migration radar_pluggy_webhook_delivery_raw: comments nas colunas de lista', () => {
  it('documenta todo valor de WEBHOOK_HMAC_STATUSES e WEBHOOK_DELIVERY_REASONS dentro do limite de 1024 chars do MySQL', async () => {
    let columns: Record<string, { comment?: string }> = {}
    const fakeQI = {
      createTable: async (_table: string, attrs: Record<string, { comment?: string }>) => {
        columns = attrs
      },
      addIndex: async () => {},
    } as unknown as QueryInterface

    await migration.up(fakeQI, Sequelize)

    expect(columns.hmac?.comment?.length).toBeLessThanOrEqual(1024)
    for (const value of WEBHOOK_HMAC_STATUSES) {
      expect(columns.hmac?.comment, `hmac sem ${value}`).toMatch(new RegExp(`\\b${value}\\b`))
    }

    expect(columns.reason?.comment?.length).toBeLessThanOrEqual(1024)
    for (const value of WEBHOOK_DELIVERY_REASONS) {
      expect(columns.reason?.comment, `reason sem ${value}`).toMatch(new RegExp(`\\b${value}\\b`))
    }
  })
})

describe('contrato: model factory de radar_pluggy_webhook_delivery_raw vs. migration real', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const queryInterface = sequelize.getQueryInterface()

  beforeAll(async () => {
    const tables = await queryInterface.showAllTables()
    if (!tables.includes('radar_pluggy_webhook_delivery_raw')) {
      try {
        await migration.up(queryInterface, Sequelize)
      } catch {
        // Ignora corrida paralela entre suítes
      }
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('toda coluna da migration real tem uma coluna correspondente no model, e vice-versa', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_webhook_delivery_raw')
    const model = definePluggyWebhookDeliveryRawModel(sequelize)

    expect(Object.keys(model.getAttributes()).sort()).toEqual(Object.keys(realColumns).sort())
  })

  it('allowNull do model bate com o allowNull real de cada coluna', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_webhook_delivery_raw')
    const model = definePluggyWebhookDeliveryRawModel(sequelize)
    const attributes: Record<string, { allowNull?: boolean } | undefined> = model.getAttributes()

    for (const [column, definition] of Object.entries(realColumns)) {
      const attribute = attributes[column]
      expect(attribute, `coluna ${column} existe na migration mas não no model`).toBeDefined()
      expect(attribute?.allowNull, `allowNull de ${column} diverge entre model e migration`).toBe(
        definition.allowNull,
      )
    }
  })

  it('down da migration desfaz índices e remove a tabela', async () => {
    const testTableName = 'test_down_webhook_delivery_raw'
    const tables = await queryInterface.showAllTables()
    if (tables.includes(testTableName)) {
      await queryInterface.dropTable(testTableName)
    }

    const proxyQI = createProxyQueryInterface(queryInterface, 'radar_pluggy_webhook_delivery_raw', testTableName)

    await migration.up(proxyQI, Sequelize)
    const tablesAfterUp = await queryInterface.showAllTables()
    expect(tablesAfterUp).toContain(testTableName)

    await migration.down(proxyQI, Sequelize)
    const tablesAfterDown = await queryInterface.showAllTables()
    expect(tablesAfterDown).not.toContain(testTableName)
  })
})
