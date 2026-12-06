import { createRequire } from 'node:module'
import { Sequelize } from 'sequelize'
import { describe, expect, it } from 'vitest'
import { PLUGGY_SOURCES } from '../../../../src/adapters/gateways/pluggy-source-catalog.js'
import { CREDIT_HOLDER_TYPES, CREDIT_STATUS_VALUES } from '../../../../src/entities/pluggy-account.js'
import {
  PLUGGY_CALL_FAILURE_KINDS,
  PLUGGY_CALL_OPERATIONS,
  PLUGGY_CALL_OUTCOMES,
  PLUGGY_CALL_SCOPES,
  PLUGGY_CALL_TRIGGERS,
} from '../../../../src/entities/pluggy-call.js'
import { ALLOWED_REFERENCE_TYPES } from '../../../../src/entities/pluggy-history-coverage.js'
import { ALLOWED_TYPES } from '../../../../src/entities/pluggy-investment-transaction.js'
import { VALID_STATUSES } from '../../../../src/entities/pluggy-item.js'
import { PLUGGY_SYNC_CONSUMERS } from '../../../../src/entities/pluggy-sync-progress.js'
import { WEBHOOK_EVENT_STATES } from '../../../../src/entities/pluggy-webhook-event.js'

const require = createRequire(import.meta.url)

type ChangeColumnOptions = { type: unknown; allowNull: boolean; comment: string }
type Migration = {
  up: (queryInterface: unknown, sequelizeLib: typeof Sequelize) => Promise<void>
  down: (queryInterface: unknown, sequelizeLib: typeof Sequelize) => Promise<void>
}

const migrationBase = require('../../../../src/infra/db/migrations/20261117230000-comentar-colunas-de-lista-radar-pluggy.cjs') as Migration
const migrationTriggersAgendados = require('../../../../src/infra/db/migrations/20261206070100-atualizar-comment-triggers-agendados-radar-pluggy.cjs') as Migration

const HISTORICO_TRIGGERS = [
  'CREDENTIAL_REGISTRATION_VALIDATION',
  'CREDENTIAL_REGISTRATION_PROVISIONING',
  'CREDENTIAL_REGISTRATION_PRELOAD',
  'WEBHOOK',
  'WEBHOOK_RECONCILIATION',
  'BOOT_RECOVERY',
  'MANUAL_HISTORY_LOAD',
  'USER_REFRESH',
  'REAL_TIME_BALANCE',
  'SYSTEM_INTERNAL',
] as const

// Coluna → constante do código e a definição atual da coluna (das migrations que a criaram).
const ESPERADO_BASE: Record<string, { valores: Iterable<string>; tipo: string; allowNull: boolean }> = {
  'radar_pluggy_items.status': { valores: VALID_STATUSES, tipo: 'VARCHAR(20)', allowNull: false },
  'radar_pluggy_investment_transactions.type': { valores: ALLOWED_TYPES, tipo: 'VARCHAR(30)', allowNull: false },
  'radar_pluggy_webhook_events.state': { valores: WEBHOOK_EVENT_STATES, tipo: 'VARCHAR(20)', allowNull: false },
  'radar_pluggy_history_coverage.reference_type': {
    valores: ALLOWED_REFERENCE_TYPES,
    tipo: 'VARCHAR(20)',
    allowNull: false,
  },
  'radar_pluggy_accounts.status': { valores: CREDIT_STATUS_VALUES, tipo: 'VARCHAR(20)', allowNull: true },
  'radar_pluggy_accounts.holder_type': { valores: CREDIT_HOLDER_TYPES, tipo: 'VARCHAR(20)', allowNull: true },
  'radar_pluggy_calls.operation': { valores: PLUGGY_CALL_OPERATIONS, tipo: 'VARCHAR(50)', allowNull: false },
  'radar_pluggy_calls.call_scope': { valores: PLUGGY_CALL_SCOPES, tipo: 'VARCHAR(30)', allowNull: false },
  'radar_pluggy_calls.trigger': { valores: HISTORICO_TRIGGERS, tipo: 'VARCHAR(50)', allowNull: false },
  'radar_pluggy_calls.outcome': { valores: PLUGGY_CALL_OUTCOMES, tipo: 'VARCHAR(20)', allowNull: false },
  'radar_pluggy_calls.failure_kind': { valores: PLUGGY_CALL_FAILURE_KINDS, tipo: 'VARCHAR(30)', allowNull: true },
  'radar_pluggy_sync_progress.consumer': { valores: PLUGGY_SYNC_CONSUMERS, tipo: 'VARCHAR(30)', allowNull: false },
  'radar_pluggy_sync_progress.source': { valores: PLUGGY_SOURCES, tipo: 'VARCHAR(30)', allowNull: false },
  'radar_pluggy_item_ingestion_leases.trigger': {
    valores: HISTORICO_TRIGGERS,
    tipo: 'VARCHAR(50)',
    allowNull: false,
  },
}

async function chamadas(migrations: Migration[], direcao: 'up' | 'down') {
  const estado = new Map<string, ChangeColumnOptions>()
  const feitas: Array<{ alvo: string; options: ChangeColumnOptions }> = []
  const fakeQueryInterface = {
    changeColumn: async (table: string, column: string, options: ChangeColumnOptions) => {
      const alvo = `${table}.${column}`
      estado.set(alvo, options)
      feitas.push({ alvo, options })
    },
  }
  for (const migration of migrations) {
    await migration[direcao](fakeQueryInterface, Sequelize)
  }
  return { feitas, estado }
}

describe('migration: comment com os valores aceitos nas colunas de lista', () => {
  it('comenta exatamente as colunas de lista, sem mudar tipo nem null', async () => {
    const { feitas: up } = await chamadas([migrationBase], 'up')

    expect(up.map((c) => c.alvo).sort()).toEqual(Object.keys(ESPERADO_BASE).sort())
    for (const { alvo, options } of up) {
      expect(String(options.type), alvo).toBe(ESPERADO_BASE[alvo]!.tipo)
      expect(options.allowNull, alvo).toBe(ESPERADO_BASE[alvo]!.allowNull)
    }
  })

  it('todo valor histórico da constante aparece no comment da migration base', async () => {
    const { feitas } = await chamadas([migrationBase], 'up')
    for (const { alvo, options } of feitas) {
      for (const valor of ESPERADO_BASE[alvo]!.valores) {
        expect(options.comment, `${alvo} sem ${valor}`).toMatch(new RegExp(`\\b${valor}\\b`))
      }
    }
  })

  it('o down da migration base limpa o comment das mesmas colunas, com o mesmo tipo', async () => {
    const { feitas: down } = await chamadas([migrationBase], 'down')

    expect(down.map((c) => c.alvo).sort()).toEqual(Object.keys(ESPERADO_BASE).sort())
    for (const { alvo, options } of down) {
      expect(options.comment, alvo).toBe('')
      expect(String(options.type), alvo).toBe(ESPERADO_BASE[alvo]!.tipo)
    }
  })

  it('estado cumulativo após a migration de triggers agendados inclui todo PLUGGY_CALL_TRIGGERS atual', async () => {
    const { estado } = await chamadas([migrationBase, migrationTriggersAgendados], 'up')

    for (const alvo of ['radar_pluggy_calls.trigger', 'radar_pluggy_item_ingestion_leases.trigger']) {
      const options = estado.get(alvo)
      expect(options).toBeDefined()
      expect(String(options!.type), alvo).toBe('VARCHAR(50)')
      expect(options!.allowNull, alvo).toBe(false)
      for (const valor of PLUGGY_CALL_TRIGGERS) {
        expect(options!.comment, `${alvo} sem ${valor}`).toMatch(new RegExp(`\\b${valor}\\b`))
      }
    }

    const { feitas: downNovo } = await chamadas([migrationTriggersAgendados], 'down')
    for (const { alvo, options } of downNovo) {
      expect(options.comment).not.toMatch(/\bSCHEDULED_INVESTMENTS_SYNC\b/)
      expect(options.comment).not.toMatch(/\bSCHEDULED_INVESTMENT_TRANSACTIONS_SYNC\b/)
      for (const valor of HISTORICO_TRIGGERS) {
        expect(options.comment, `${alvo} down sem ${valor}`).toMatch(new RegExp(`\\b${valor}\\b`))
      }
    }
  })
})
