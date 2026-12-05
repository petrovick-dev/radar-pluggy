import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Sequelize, type Model, type QueryInterface } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PluggyItemCredentialResolver } from '../../../../src/adapters/gateways/pluggy-item-credential.resolver.js'
import AcceptPluggyWebhookImpl from '../../../../src/adapters/gateways/pluggy-webhook/accept-pluggy-webhook.impl.js'
import { PluggyCredentialItemRep } from '../../../../src/adapters/repositories/pluggy-credential-item.rep.js'
import { PluggyCredentialRep } from '../../../../src/adapters/repositories/pluggy-credential.rep.js'
import { PluggyWebhookDeliveryRawRep } from '../../../../src/adapters/repositories/pluggy-webhook-delivery-raw.rep.js'
import { PluggyWebhookEventRep } from '../../../../src/adapters/repositories/pluggy-webhook-event.rep.js'
import { PluggyCredential } from '../../../../src/entities/pluggy-credential.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { definePluggyCredentialItemModel } from '../../../../src/infra/db/models/pluggy-credential-item-model.js'
import { definePluggyCredentialModel } from '../../../../src/infra/db/models/pluggy-credential-model.js'
import { definePluggyWebhookDeliveryRawModel } from '../../../../src/infra/db/models/pluggy-webhook-delivery-raw-model.js'
import {
  definePluggyWebhookEventModel,
  type PluggyWebhookEventRow,
} from '../../../../src/infra/db/models/pluggy-webhook-event-model.js'
import { AcceptPluggyWebhookInteractor } from '../../../../src/interactors/pluggy-webhook/accept/accept-pluggy-webhook.interactor.js'
import { testDatabaseConfig } from '../../../support/test-database-config.js'

const require = createRequire(import.meta.url)
const rawMigration = require('../../../../src/infra/db/migrations/20261205100000-criar-radar-pluggy-webhook-delivery-raw.cjs') as {
  up: (queryInterface: QueryInterface, sequelizeLib: typeof Sequelize) => Promise<void>
}

function signPayload(secret: string, rawBody: Buffer, timestampSeconds = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${timestampSeconds}.`, 'utf8').update(rawBody).digest('hex')
  return `t=${timestampSeconds},v1=${v1}`
}

describe('AcceptPluggyWebhookImpl — criptografia HMAC, anti-bypass e resiliência (sem banco)', () => {
  function buildMemoryImpl(options: {
    signingSecrets?: Readonly<Record<string, string>>
    credentialByItem?: PluggyCredential | { missing: 'LINK' | 'CREDENTIAL' }
    credentialByClient?: PluggyCredential | undefined
    recordOutcome?: () => Promise<void>
  }) {
    const errorLogs: Array<{ message: string; extra: unknown }> = []
    const resolution =
      options.credentialByItem instanceof PluggyCredential
        ? { clientId: options.credentialByItem.getClientId() }
        : (options.credentialByItem ?? { missing: 'LINK' as const })

    const container = {
      db: {},
      logger: {
        addContext: () => {},
        info: () => {},
        warn: () => {},
        error: (message: string, extra: unknown) => {
          errorLogs.push({ message, extra })
        },
      },
      getTransaction: () => null,
      setTransaction: () => {},
      webhookSigningSecrets: options.signingSecrets ?? {},
      requestId: '11111111-2222-3333-4444-555555555555',
      pluggyWebhookDeliveryRawRep: {
        recordArrival: async () => 1,
        recordOutcome: options.recordOutcome ?? (async () => {}),
      },
      pluggyItemCredentialResolver: {
        resolveClientIdFor: async () => resolution,
      },
      pluggyCredentialRep: {
        hasClientId: async () => options.credentialByClient !== undefined,
      },
      pluggyWebhookEventRep: {
        enqueue: async () => ({ alreadyKnown: false }),
      },
    } as unknown as AppContainer

    return { impl: new AcceptPluggyWebhookImpl(container), errorLogs }
  }

  it('verifica X-Pluggy-Signature sobre os bytes brutos exatos (com espaçamento não canônico) e distingue válida, expirada, inválida e ausente', () => {
    const signingSecret = `whsec_${'f'.repeat(64)}`
    const clientId = randomUUID()
    const { impl } = buildMemoryImpl({ signingSecrets: { [clientId]: signingSecret } })
    const nonCanonicalRaw = Buffer.from(`{\n  "clientId" : "${clientId}",  "event" : "item/updated"\n}`, 'utf8')

    expect(
      impl.verifyApplicationSignature(clientId, nonCanonicalRaw, signPayload(signingSecret, nonCanonicalRaw)),
    ).toEqual({ ok: true, hmac: 'VALID' })

    // Re-serializar alteraria os bytes e quebraria a assinatura — prova uso dos bytes originais.
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(nonCanonicalRaw.toString('utf8'))), 'utf8')
    expect(
      impl.verifyApplicationSignature(clientId, reserialized, signPayload(signingSecret, nonCanonicalRaw)),
    ).toEqual({ ok: false, hmac: 'INVALID', reason: 'SIGNATURE_INVALID' })

    const expiredTimestamp = Math.floor(Date.now() / 1000) - 301
    expect(
      impl.verifyApplicationSignature(
        clientId,
        nonCanonicalRaw,
        signPayload(signingSecret, nonCanonicalRaw, expiredTimestamp),
      ),
    ).toEqual({ ok: false, hmac: 'EXPIRED', reason: 'SIGNATURE_EXPIRED' })

    // Assinatura forjada com timestamp antigo cai em SIGNATURE_INVALID, nunca em SIGNATURE_EXPIRED.
    expect(
      impl.verifyApplicationSignature(clientId, nonCanonicalRaw, `t=1,v1=${'0'.repeat(64)}`),
    ).toEqual({ ok: false, hmac: 'INVALID', reason: 'SIGNATURE_INVALID' })

    expect(impl.verifyApplicationSignature(clientId, nonCanonicalRaw, '')).toEqual({
      ok: false,
      hmac: 'MISSING',
      reason: 'SIGNATURE_MISSING',
    })

    // Application ainda fora do mapa de segredos: ativação gradual devolve NOT_REQUIRED.
    expect(impl.verifyApplicationSignature(randomUUID(), nonCanonicalRaw, '')).toEqual({
      ok: true,
      hmac: 'NOT_REQUIRED',
    })

    // Propriedade herdada de Object.prototype nunca é tratada como clientId configurado.
    expect(impl.verifyApplicationSignature('toString', nonCanonicalRaw, '')).toEqual({
      ok: true,
      hmac: 'NOT_REQUIRED',
    })
  })

  it('impede bypass de HMAC por omissão de clientId ou troca por outra Application', async () => {
    const clientIdA = randomUUID()
    const signingSecretA = `whsec_${'1'.repeat(64)}`
    const credentialA = PluggyCredential.reconstitute({
      id: 10,
      personId: 1,
      clientId: clientIdA,
      clientSecret: 'secret-api',
    })
    const { impl } = buildMemoryImpl({
      signingSecrets: { [clientIdA]: signingSecretA },
      credentialByItem: credentialA,
    })
    const rawBody = Buffer.from(JSON.stringify({ eventId: 'evt-1', itemId: 'item-a', event: 'item/updated' }), 'utf8')

    // Chamador omite clientId ("") tentando cair em NOT_REQUIRED: credencial exige HMAC mesmo assim.
    await expect(
      impl.authenticateItemNotification({
        itemId: 'item-a',
        clientId: '',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'MISSING', reason: 'SIGNATURE_MISSING' })

    // Se enviar assinatura válida da própria credencial mesmo sem clientId no JSON, aceita e eleva hmac a VALID.
    await expect(
      impl.authenticateItemNotification({
        itemId: 'item-a',
        clientId: '',
        rawBody,
        signatureHeader: signPayload(signingSecretA, rawBody),
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: true, hmac: 'VALID' })

    // Chamador envia clientId de outra Application para item pertencente a credentialA.
    await expect(
      impl.authenticateItemNotification({
        itemId: 'item-a',
        clientId: randomUUID(),
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CLIENT_ID_MISMATCH' })

    // Vínculo aponta para credencial ausente no banco: distingue CREDENTIAL_NOT_FOUND de ITEM_NOT_LINKED.
    const { impl: missingCredentialImpl } = buildMemoryImpl({ credentialByItem: { missing: 'CREDENTIAL' } })
    await expect(
      missingCredentialImpl.authenticateItemNotification({
        itemId: 'item-a',
        clientId: clientIdA,
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CREDENTIAL_NOT_FOUND' })
  })

  it('autentica evento sem item (connector/status_updated) por HMAC válido ou por credencial cadastrada, e recusa sem clientId', async () => {
    const clientId = randomUUID()
    const { impl: withHmacOnly } = buildMemoryImpl({ credentialByClient: undefined })

    await expect(
      withHmacOnly.authenticateItemlessNotification({
        clientId,
        hmac: 'VALID',
      }),
    ).resolves.toEqual({ ok: true, hmac: 'VALID' })

    await expect(
      withHmacOnly.authenticateItemlessNotification({
        clientId,
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CREDENTIAL_NOT_FOUND' })

    const credential = PluggyCredential.reconstitute({ id: 10, personId: 1, clientId, clientSecret: 'secret-api' })
    const { impl } = buildMemoryImpl({ credentialByClient: credential })
    await expect(
      impl.authenticateItemlessNotification({ clientId: '', hmac: 'NOT_REQUIRED' }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'PAYLOAD_INCOMPLETE' })
    await expect(
      impl.authenticateItemlessNotification({ clientId, hmac: 'NOT_REQUIRED' }),
    ).resolves.toEqual({ ok: true, hmac: 'NOT_REQUIRED' })
  })

  it('falha ao atualizar desfecho em radar_pluggy_webhook_delivery_raw loga erro sem estourar exceção', async () => {
    const { impl, errorLogs } = buildMemoryImpl({
      recordOutcome: async () => {
        throw new Error('queda momentanea')
      },
    })

    await expect(
      impl.recordDeliveryOutcome(123, { hmac: 'VALID', reason: 'ACCEPTED', httpStatus: 202 }),
    ).resolves.toBeUndefined()
    expect(errorLogs).toHaveLength(1)
  })
})

// Requer MySQL alcançável: prova a resolução do vínculo sem provisionamento de webhook.
describe('AcceptPluggyWebhookImpl — integração MySQL sem provisionamento de webhook', () => {
  const dbConfig = testDatabaseConfig()
  // Pool de 1 conexão fixa: garante que a `TEMPORARY TABLE` de eventos viva na mesma sessão MySQL do
  // começo ao fim da suíte sem disputar `radar_pluggy_webhook_events` nem metadata lock global.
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
  const credentialModel = definePluggyCredentialModel(sequelize)
  const credentialItemModel = definePluggyCredentialItemModel(sequelize)
  // Tabela espelho (`LIKE radar_pluggy_webhook_events`): preserva a constraint única real de `event_id`
  // no MySQL sem competir com o `claimNextPending()` global de `pluggy-webhook-event.rep.test.ts`.
  const isolatedEventsTable = 'test_accept_pluggy_webhook_events'
  const webhookEventModel = sequelize.define<Model<PluggyWebhookEventRow>>(
    'TestAcceptPluggyWebhookEvent',
    definePluggyWebhookEventModel(sequelize).getAttributes(),
    { tableName: isolatedEventsTable, timestamps: false },
  )
  const deliveryRawModel = definePluggyWebhookDeliveryRawModel(sequelize)

  const credentialEncryptionKey = randomBytes(32).toString('base64')
  const credentialIds: number[] = []
  const itemIds: string[] = []
  const eventIds: string[] = []

  beforeAll(async () => {
    const qi = sequelize.getQueryInterface()
    const tables = await qi.showAllTables()
    if (!tables.includes('radar_pluggy_webhook_delivery_raw')) {
      try {
        await rawMigration.up(qi, Sequelize)
      } catch {
        // Ignora corrida paralela
      }
    }
    await sequelize.query(
      `CREATE TEMPORARY TABLE \`${isolatedEventsTable}\` LIKE \`radar_pluggy_webhook_events\``,
    )
  })

  function buildDbImpl(signingSecrets: Record<string, string> = {}) {
    const container = {
      db: {
        models: {
          pluggyCredential: credentialModel,
          pluggyCredentialItem: credentialItemModel,
          pluggyWebhookEvent: webhookEventModel,
          pluggyWebhookDeliveryRaw: deliveryRawModel,
        },
      },
      logger: { addContext: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getTransaction: () => null,
      setTransaction: () => {},
      credentialEncryptionKey,
      webhookSigningSecrets: signingSecrets,
      requestId: randomUUID(),
    } as unknown as AppContainer

    const mutable = container as unknown as Record<string, unknown>
    mutable.pluggyCredentialRep = new PluggyCredentialRep(container)
    mutable.pluggyCredentialItemRep = new PluggyCredentialItemRep(container)
    mutable.pluggyWebhookEventRep = new PluggyWebhookEventRep(container)
    mutable.pluggyWebhookDeliveryRawRep = new PluggyWebhookDeliveryRawRep(container)
    mutable.pluggyItemCredentialResolver = new PluggyItemCredentialResolver(container)
    const impl = new AcceptPluggyWebhookImpl(container)
    mutable.acceptPluggyWebhookImpl = impl

    return { impl, container }
  }

  async function seedCredential(
    container: AppContainer,
  ): Promise<{ itemId: string; clientId: string }> {
    const credentialRep = new PluggyCredentialRep(container)
    const clientId = randomUUID()
    const credential = await credentialRep.create({
      personId: 1,
      clientId,
      clientSecret: 'client-secret',
    })
    const credentialId = credential.requireId()
    credentialIds.push(credentialId)

    const itemId = randomUUID()
    itemIds.push(itemId)
    await new PluggyCredentialItemRep(container).linkItem(credentialId, itemId)

    return { itemId, clientId }
  }

  afterEach(async () => {
    for (const eventId of eventIds.splice(0)) {
      await deliveryRawModel.destroy({ where: { event_id: eventId } })
      await webhookEventModel.destroy({ where: { event_id: eventId } })
    }
    while (itemIds.length > 0) {
      const itemId = itemIds.pop()
      if (itemId !== undefined) {
        await credentialItemModel.destroy({ where: { item_id: itemId } })
      }
    }
    while (credentialIds.length > 0) {
      const id = credentialIds.pop()
      if (id !== undefined) {
        await credentialModel.destroy({ where: { id } })
      }
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('aceita uma credencial vinculada sem webhook provisionado e recusa item sem vínculo', async () => {
    const { impl, container } = buildDbImpl()
    const { itemId, clientId } = await seedCredential(container)
    const input = {
      itemId,
      clientId,
      rawBody: Buffer.from('{}', 'utf8'),
      signatureHeader: '',
      hmac: 'NOT_REQUIRED' as const,
    }

    await expect(impl.authenticateItemNotification(input)).resolves.toEqual({ ok: true, hmac: 'NOT_REQUIRED' })
    await expect(
      impl.authenticateItemNotification({ ...input, itemId: randomUUID() }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'ITEM_NOT_LINKED' })
  })

  it.each([true, false])('aceita e deduplica sem header com assinatura configurada = %s', async (signed) => {
    const signingSecrets: Record<string, string> = {}
    const { container } = buildDbImpl(signingSecrets)
    const { itemId, clientId } = await seedCredential(container)
    const signingSecret = `whsec_${'b'.repeat(64)}`
    if (signed) {
      signingSecrets[clientId] = signingSecret
    }
    // Um registro legado ilegível não deve afetar a recepção nem com nem sem HMAC configurado.
    await credentialModel.update(
      {
        webhook_id: randomUUID(),
        webhook_url: 'https://example.com/webhooks/pluggy',
        webhook_event: 'all',
        webhook_secret: 'cifra-invalida',
      },
      { where: { client_id: clientId } },
    )

    const eventId = randomUUID()
    eventIds.push(eventId)
    const rawBody = Buffer.from(JSON.stringify({ itemId, clientId, eventId, event: 'item/updated' }))
    const input = {
      rawBody,
      signatureHeader: signed ? signPayload(signingSecret, rawBody) : '',
      sourceIp: undefined,
      forwardedFor: undefined,
      userAgent: undefined,
    }
    const interactor = new AcceptPluggyWebhookInteractor(container)

    await expect(interactor.execute(input)).resolves.toEqual({ data: { outcome: 'ENQUEUED', alreadyKnown: false } })
    await expect(interactor.execute(input)).resolves.toEqual({ data: { outcome: 'ENQUEUED', alreadyKnown: true } })
    expect(await webhookEventModel.count({ where: { event_id: eventId } })).toBe(1)
    const audit = await deliveryRawModel.findAll({ where: { event_id: eventId }, order: [['id', 'ASC']] })
    const hmac = signed ? 'VALID' : 'NOT_REQUIRED'
    expect(audit.map((row) => row.get())).toMatchObject([
      { hmac, http_status: 202, reason: 'ACCEPTED' },
      { hmac, http_status: 202, reason: 'ALREADY_KNOWN' },
    ])
  })

  it('audita connector/status_updated sem item com 204 (EVENT_IGNORED) via HMAC ou credencial cadastrada', async () => {
    const signedOnlyClientId = randomUUID()
    const signingSecret = `whsec_${'c'.repeat(64)}`
    const { container } = buildDbImpl({ [signedOnlyClientId]: signingSecret })
    const { clientId: registeredClientId } = await seedCredential(container)
    await credentialModel.update({ webhook_secret: 'cifra-invalida' }, { where: { client_id: registeredClientId } })
    const interactor = new AcceptPluggyWebhookInteractor(container)

    const signedEventId = randomUUID()
    eventIds.push(signedEventId)
    const signedBody = Buffer.from(
      JSON.stringify({ eventId: signedEventId, event: 'connector/status_updated', clientId: signedOnlyClientId }),
    )
    await expect(
      interactor.execute({
        rawBody: signedBody,
        signatureHeader: signPayload(signingSecret, signedBody),
        sourceIp: '52.67.145.81',
        forwardedFor: '52.67.145.81',
        userAgent: 'Pluggy/1.0',
      }),
    ).resolves.toEqual({ data: { outcome: 'IGNORED' } })

    const unsignedEventId = randomUUID()
    eventIds.push(unsignedEventId)
    const unsignedBody = Buffer.from(
      JSON.stringify({ eventId: unsignedEventId, event: 'connector/status_updated', clientId: registeredClientId }),
    )
    await expect(
      interactor.execute({
        rawBody: unsignedBody,
        signatureHeader: '',
        sourceIp: undefined,
        forwardedFor: undefined,
        userAgent: undefined,
      }),
    ).resolves.toEqual({ data: { outcome: 'IGNORED' } })

    expect(await webhookEventModel.count({ where: { event_id: [signedEventId, unsignedEventId] } })).toBe(0)
    const signedAudit = await deliveryRawModel.findOne({ where: { event_id: signedEventId } })
    const unsignedAudit = await deliveryRawModel.findOne({ where: { event_id: unsignedEventId } })
    expect(signedAudit?.get()).toMatchObject({ hmac: 'VALID', http_status: 204, reason: 'EVENT_IGNORED' })
    expect(unsignedAudit?.get()).toMatchObject({ hmac: 'NOT_REQUIRED', http_status: 204, reason: 'EVENT_IGNORED' })
  })
})
