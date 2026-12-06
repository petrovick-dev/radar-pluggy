import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { UniqueConstraintError, type QueryInterface } from 'sequelize'
import { afterAll, describe, expect, it } from 'vitest'
import { definePluggyConsentModel } from '../../../../src/infra/db/models/pluggy-consent-model.js'
import { createDatabaseConnection } from '../../../../src/infra/db/database.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

// Requer MySQL alcançável (MYSQL_HOST etc.) e schema provisionado via `sequelize-cli db:migrate`
// — mesmo fluxo do CI (.github/workflows/ci.yml) e localmente em `oplab_radar_test`.
const require = createRequire(import.meta.url)
const consentUniqueMigration = require('../../../../src/infra/db/migrations/20261206180000-remover-unique-consent-id-radar-pluggy-consents.cjs') as {
  up: (queryInterface: QueryInterface) => Promise<void>
  down: (queryInterface: QueryInterface) => Promise<void>
}

interface IndexSummary {
  name: string
  unique: boolean
  fields: Array<{ attribute: string }>
}

function isDuplicateKeyError(err: unknown): boolean {
  if (err instanceof UniqueConstraintError) {
    return true
  }
  if (typeof err !== 'object' || err === null) {
    return false
  }
  const candidate = err as { original?: { code?: string }; parent?: { code?: string } }
  return candidate.original?.code === 'ER_DUP_ENTRY' || candidate.parent?.code === 'ER_DUP_ENTRY'
}

describe('contrato: model factory de radar_pluggy_consents vs. migration real', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const queryInterface = sequelize.getQueryInterface()

  afterAll(async () => {
    await sequelize.close()
  })

  it('toda coluna da migration real tem uma coluna correspondente no model, e vice-versa', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_consents')
    const model = definePluggyConsentModel(sequelize)

    expect(Object.keys(model.getAttributes()).sort()).toEqual(Object.keys(realColumns).sort())
  })

  it('allowNull do model bate com o allowNull real de cada coluna', async () => {
    const realColumns = await queryInterface.describeTable('radar_pluggy_consents')
    const model = definePluggyConsentModel(sequelize)
    const attributes: Record<string, { allowNull?: boolean } | undefined> = model.getAttributes()

    for (const [column, definition] of Object.entries(realColumns)) {
      const attribute = attributes[column]
      expect(attribute, `coluna ${column} existe na migration mas não no model`).toBeDefined()
      expect(attribute?.allowNull, `allowNull de ${column} diverge entre model e migration`).toBe(
        definition.allowNull,
      )
    }
  })

  it('model e índices físicos exigem unicidade apenas em item_id, nunca em consent_id', async () => {
    const model = definePluggyConsentModel(sequelize)
    const attributes = model.getAttributes() as Record<string, { unique?: unknown } | undefined>

    expect(attributes.item_id?.unique).toBe(true)
    expect(attributes.consent_id?.unique).toBeUndefined()

    const indexes = (await queryInterface.showIndex('radar_pluggy_consents')) as IndexSummary[]
    const itemIdIndex = indexes.find((idx) => idx.name === 'uq_radar_pluggy_consents_item_id')
    const consentIdIndex = indexes.find((idx) => idx.name === 'idx_radar_pluggy_consents_consent_id')
    const legacyUniqueConsentIndex = indexes.find((idx) => idx.name === 'uq_radar_pluggy_consents_consent_id')

    expect(itemIdIndex).toBeDefined()
    expect(itemIdIndex?.unique).toBe(true)
    expect(itemIdIndex?.fields.map((f) => f.attribute)).toEqual(['item_id'])

    expect(consentIdIndex).toBeDefined()
    expect(consentIdIndex?.unique).toBe(false)
    expect(consentIdIndex?.fields.map((f) => f.attribute)).toEqual(['consent_id'])

    expect(legacyUniqueConsentIndex).toBeUndefined()
  })

  it('migration 20261206180000 executa up/down atomicamente e recusa down com consent_id duplicado preservando dados e índices', async () => {
    const tableName = `test_consent_unique_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const proxyQueryInterface = {
      sequelize: {
        query: (sql: string, options?: Record<string, unknown>) =>
          queryInterface.sequelize.query(sql.replace(/\bradar_pluggy_consents\b/g, tableName), options),
      },
    } as unknown as QueryInterface

    const listIndexes = async () => (await queryInterface.showIndex(tableName)) as IndexSummary[]

    try {
      await queryInterface.sequelize.query(`CREATE TABLE \`${tableName}\` LIKE \`radar_pluggy_consents\``)
      await queryInterface.sequelize.query(
        `ALTER TABLE \`${tableName}\` DROP INDEX \`idx_radar_pluggy_consents_consent_id\`, ADD UNIQUE INDEX \`uq_radar_pluggy_consents_consent_id\` (\`consent_id\`)`,
      )

      const preUpIndexes = await listIndexes()
      expect(preUpIndexes.find((i) => i.name === 'uq_radar_pluggy_consents_consent_id')?.unique).toBe(true)
      expect(preUpIndexes.find((i) => i.name === 'uq_radar_pluggy_consents_item_id')?.unique).toBe(true)
      expect(preUpIndexes.find((i) => i.name === 'idx_radar_pluggy_consents_consent_id')).toBeUndefined()

      await consentUniqueMigration.up(proxyQueryInterface)

      const afterUpIndexes = await listIndexes()
      expect(afterUpIndexes.find((i) => i.name === 'idx_radar_pluggy_consents_consent_id')?.unique).toBe(false)
      expect(afterUpIndexes.find((i) => i.name === 'uq_radar_pluggy_consents_consent_id')).toBeUndefined()
      expect(afterUpIndexes.find((i) => i.name === 'uq_radar_pluggy_consents_item_id')?.unique).toBe(true)

      await consentUniqueMigration.down(proxyQueryInterface)

      const afterDownIndexes = await listIndexes()
      expect(afterDownIndexes.find((i) => i.name === 'uq_radar_pluggy_consents_consent_id')?.unique).toBe(true)
      expect(afterDownIndexes.find((i) => i.name === 'idx_radar_pluggy_consents_consent_id')).toBeUndefined()
      expect(afterDownIndexes.find((i) => i.name === 'uq_radar_pluggy_consents_item_id')?.unique).toBe(true)

      await consentUniqueMigration.up(proxyQueryInterface)

      const item1 = randomUUID()
      const item2 = randomUUID()
      const sharedConsentId = randomUUID()
      const now = new Date('2026-12-06T12:00:00.000Z')
      await queryInterface.sequelize.query(
        `INSERT INTO \`${tableName}\` (item_id, consent_id, granted_at, created_at, updated_at) VALUES (:item1, :consentId, :now, :now, :now), (:item2, :consentId, :now, :now, :now)`,
        {
          replacements: {
            item1,
            item2,
            consentId: sharedConsentId,
            now,
          },
        },
      )

      let downError: unknown
      try {
        await consentUniqueMigration.down(proxyQueryInterface)
      } catch (err) {
        downError = err
      }

      expect(isDuplicateKeyError(downError)).toBe(true)

      const [rows] = (await queryInterface.sequelize.query(
        `SELECT item_id, consent_id FROM \`${tableName}\` ORDER BY id ASC`,
      )) as [Array<{ item_id: string; consent_id: string }>, unknown]
      expect(rows).toEqual([
        { item_id: item1, consent_id: sharedConsentId },
        { item_id: item2, consent_id: sharedConsentId },
      ])

      const indexesAfterFailedDown = await listIndexes()
      expect(indexesAfterFailedDown.find((i) => i.name === 'idx_radar_pluggy_consents_consent_id')?.unique).toBe(false)
      expect(indexesAfterFailedDown.find((i) => i.name === 'uq_radar_pluggy_consents_item_id')?.unique).toBe(true)
      expect(indexesAfterFailedDown.find((i) => i.name === 'uq_radar_pluggy_consents_consent_id')).toBeUndefined()
    } finally {
      await queryInterface.sequelize.query(`DROP TABLE IF EXISTS \`${tableName}\``)
    }
  })
})
