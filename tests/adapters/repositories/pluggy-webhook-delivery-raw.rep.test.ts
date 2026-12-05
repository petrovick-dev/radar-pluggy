import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { Sequelize, type QueryInterface } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PluggyWebhookDeliveryRawRep } from '../../../src/adapters/repositories/pluggy-webhook-delivery-raw.rep.js'
import type { AppContainer } from '../../../src/infra/bootstrap/register.js'
import { createDatabaseConnection } from '../../../src/infra/db/database.js'
import { definePluggyWebhookDeliveryRawModel } from '../../../src/infra/db/models/pluggy-webhook-delivery-raw-model.js'
import { testDatabaseConfig } from '../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const migration = require('../../../src/infra/db/migrations/20261205100000-criar-radar-pluggy-webhook-delivery-raw.cjs') as {
  up: (queryInterface: QueryInterface, sequelizeLib: typeof Sequelize) => Promise<void>
}

describe('PluggyWebhookDeliveryRawRep — truncamento e formato de escrita (sem banco)', () => {
  it('trunca campos prévios não validados ao limite das colunas preservando raw_body integral e repassa desfecho ao update', async () => {
    let createdPayload: Record<string, unknown> | undefined
    let updatedArgs: { values?: unknown; options?: unknown } | undefined

    const fakeModel = {
      create: async (values: Record<string, unknown>) => {
        createdPayload = values
        return { get: () => ({ id: 55 }) }
      },
      update: async (values: unknown, options: unknown) => {
        updatedArgs = { values, options }
        return [1]
      },
    }

    const rep = new PluggyWebhookDeliveryRawRep({
      db: { models: { pluggyWebhookDeliveryRaw: fakeModel } },
    } as unknown as AppContainer)
    const rawBody = JSON.stringify({ eventId: 'e'.repeat(200) })

    const id = await rep.recordArrival({
      requestId: '11111111-2222-3333-4444-555555555555',
      receivedAt: new Date('2026-12-05T10:00:00.000Z'),
      sourceIp: '1'.repeat(100),
      forwardedFor: 'f'.repeat(400),
      userAgent: 'u'.repeat(400),
      bodySize: Buffer.byteLength(rawBody),
      rawBody,
      clientId: 'c'.repeat(200),
      eventId: 'e'.repeat(200),
      itemId: 'i'.repeat(100),
      event: 'v'.repeat(120),
    })

    expect(id).toBe(55)
    expect(createdPayload?.event_id).toHaveLength(64)
    expect(createdPayload?.client_id).toHaveLength(64)
    expect(createdPayload?.item_id).toHaveLength(36)
    expect(createdPayload?.event).toHaveLength(50)
    expect(createdPayload?.source_ip).toHaveLength(45)
    expect(createdPayload?.forwarded_for).toHaveLength(255)
    expect(createdPayload?.user_agent).toHaveLength(255)
    expect(createdPayload?.raw_body).toBe(rawBody)

    const finishedAt = new Date('2026-12-05T10:00:00.050Z')
    await rep.recordOutcome(55, {
      hmac: 'VALID',
      reason: 'ACCEPTED',
      httpStatus: 202,
      finishedAt,
    })

    expect(updatedArgs).toEqual({
      values: { hmac: 'VALID', reason: 'ACCEPTED', http_status: 202, finished_at: finishedAt },
      options: { where: { id: 55 } },
    })
  })
})

describe('PluggyWebhookDeliveryRawRep — integração MySQL', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const model = definePluggyWebhookDeliveryRawModel(sequelize)
  const createdIds: number[] = []

  beforeAll(async () => {
    const qi = sequelize.getQueryInterface()
    const tables = await qi.showAllTables()
    if (!tables.includes('radar_pluggy_webhook_delivery_raw')) {
      try {
        await migration.up(qi, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
  })

  afterEach(async () => {
    while (createdIds.length > 0) {
      const id = createdIds.pop()
      if (id !== undefined) {
        await model.destroy({ where: { id } })
      }
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('persiste duas tentativas do mesmo eventId como linhas separadas e atualiza apenas o desfecho da tentativa alvo', async () => {
    const rep = new PluggyWebhookDeliveryRawRep({
      db: { models: { pluggyWebhookDeliveryRaw: model } },
    } as unknown as AppContainer)
    const eventId = `evt-${randomUUID()}`

    const firstId = await rep.recordArrival({
      requestId: randomUUID(),
      receivedAt: new Date('2026-12-05T10:00:00.000Z'),
      sourceIp: '52.67.145.81',
      forwardedFor: '52.67.145.81',
      userAgent: 'Pluggy-Webhook/1.0',
      bodySize: 42,
      rawBody: JSON.stringify({ eventId, itemId: 'item-1', event: 'item/updated' }),
      clientId: 'client-1',
      eventId,
      itemId: 'item-1',
      event: 'item/updated',
    })
    createdIds.push(firstId)

    const secondId = await rep.recordArrival({
      requestId: randomUUID(),
      receivedAt: new Date('2026-12-05T10:15:00.000Z'),
      sourceIp: '52.67.145.81',
      forwardedFor: '52.67.145.81',
      userAgent: 'Pluggy-Webhook/1.0',
      bodySize: 42,
      rawBody: JSON.stringify({ eventId, itemId: 'item-1', event: 'item/updated' }),
      clientId: 'client-1',
      eventId,
      itemId: 'item-1',
      event: 'item/updated',
    })
    createdIds.push(secondId)

    expect(secondId).not.toBe(firstId)

    await rep.recordOutcome(firstId, {
      hmac: 'VALID',
      reason: 'ACCEPTED',
      httpStatus: 202,
      finishedAt: new Date('2026-12-05T10:00:00.120Z'),
    })

    const firstRow = (await model.findByPk(firstId))?.get()
    const secondRow = (await model.findByPk(secondId))?.get()

    expect(firstRow?.reason).toBe('ACCEPTED')
    expect(firstRow?.hmac).toBe('VALID')
    expect(firstRow?.http_status).toBe(202)
    expect(secondRow?.reason).toBeNull()
    expect(secondRow?.http_status).toBeNull()
  })

  it('grava em autocommit fora da transação do escopo: rollback da transação de negócio não apaga a tentativa auditada', async () => {
    const tx = await sequelize.transaction()
    const rep = new PluggyWebhookDeliveryRawRep({
      db: { models: { pluggyWebhookDeliveryRaw: model } },
      getTransaction: () => tx,
    } as unknown as AppContainer)

    const id = await rep.recordArrival({
      requestId: randomUUID(),
      receivedAt: new Date(),
      sourceIp: '52.67.145.81',
      forwardedFor: undefined,
      userAgent: undefined,
      bodySize: 12,
      rawBody: '{"x":1}',
      clientId: undefined,
      eventId: undefined,
      itemId: undefined,
      event: undefined,
    })
    createdIds.push(id)

    await tx.rollback()

    const persisted = await model.findByPk(id)
    expect(persisted).not.toBeNull()
    expect(persisted?.get().raw_body).toBe('{"x":1}')
  })

  it('trunca campos extraídos acima do limite físico da coluna sem perder o raw_body integral', async () => {
    const rep = new PluggyWebhookDeliveryRawRep({
      db: { models: { pluggyWebhookDeliveryRaw: model } },
    } as unknown as AppContainer)
    const oversizedEventId = 'e'.repeat(200)
    const rawBody = JSON.stringify({ eventId: oversizedEventId })

    const id = await rep.recordArrival({
      requestId: randomUUID(),
      receivedAt: new Date(),
      sourceIp: '1'.repeat(100),
      forwardedFor: 'f'.repeat(400),
      userAgent: 'u'.repeat(400),
      bodySize: Buffer.byteLength(rawBody),
      rawBody,
      clientId: 'c'.repeat(200),
      eventId: oversizedEventId,
      itemId: 'i'.repeat(100),
      event: 'v'.repeat(120),
    })
    createdIds.push(id)

    const row = (await model.findByPk(id))?.get()
    expect(row?.event_id).toHaveLength(64)
    expect(row?.client_id).toHaveLength(64)
    expect(row?.item_id).toHaveLength(36)
    expect(row?.event).toHaveLength(50)
    expect(row?.user_agent).toHaveLength(255)
    expect(row?.raw_body).toBe(rawBody)
  })
})
