import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Sequelize, type QueryInterface } from 'sequelize'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PluggyItemCredentialResolver } from '../../../../src/adapters/gateways/pluggy-item-credential.resolver.js'
import AcceptPluggyWebhookImpl from '../../../../src/adapters/gateways/pluggy-webhook/accept-pluggy-webhook.impl.js'
import { PluggyCredentialItemRep } from '../../../../src/adapters/repositories/pluggy-credential-item.rep.js'
import { PluggyCredentialRep } from '../../../../src/adapters/repositories/pluggy-credential.rep.js'
import { PluggyWebhookDeliveryRawRep } from '../../../../src/adapters/repositories/pluggy-webhook-delivery-raw.rep.js'
import { PluggyWebhookEventRep } from '../../../../src/adapters/repositories/pluggy-webhook-event.rep.js'
import { PluggyCredential } from '../../../../src/entities/pluggy-credential.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { createDatabaseConnection } from '../../../../src/infra/db/database.js'
import { definePluggyCredentialItemModel } from '../../../../src/infra/db/models/pluggy-credential-item-model.js'
import { definePluggyCredentialModel } from '../../../../src/infra/db/models/pluggy-credential-model.js'
import { definePluggyWebhookDeliveryRawModel } from '../../../../src/infra/db/models/pluggy-webhook-delivery-raw-model.js'
import { definePluggyWebhookEventModel } from '../../../../src/infra/db/models/pluggy-webhook-event-model.js'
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
    credentialByItem?: PluggyCredential | { missing: 'LINK' } | { missing: 'CREDENTIAL'; credentialId: number }
    credentialByClient?: PluggyCredential | undefined
    recordOutcome?: () => Promise<void>
  }) {
    const errorLogs: Array<{ message: string; extra: unknown }> = []
    const resolution =
      options.credentialByItem instanceof PluggyCredential
        ? { credential: options.credentialByItem }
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
        resolveCredentialFor: async () => resolution,
      },
      pluggyCredentialRep: {
        findByClientId: async () => options.credentialByClient,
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
      webhook: {
        secret: 'segredo-conector-a',
        webhookId: 'wh-1',
        url: 'https://radar-pluggy.petrovick.dev/webhooks/pluggy',
        event: 'all',
      },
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
        providedSecret: 'segredo-conector-a',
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
        providedSecret: 'segredo-conector-a',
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
        providedSecret: 'segredo-conector-a',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CLIENT_ID_MISMATCH' })
  })

  it('autentica evento sem item (connector/status_updated) por HMAC válido ou por credencial + segredo de conector', async () => {
    const clientId = randomUUID()
    const { impl: withHmacOnly } = buildMemoryImpl({ credentialByClient: undefined })

    await expect(
      withHmacOnly.authenticateItemlessNotification({
        clientId,
        providedSecret: '',
        hmac: 'VALID',
      }),
    ).resolves.toEqual({ ok: true, hmac: 'VALID' })

    await expect(
      withHmacOnly.authenticateItemlessNotification({
        clientId,
        providedSecret: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CREDENTIAL_NOT_FOUND' })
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

// Requer MySQL alcançável: prova a decifragem real do segredo de conector por credencial do item.
describe('AcceptPluggyWebhookImpl — integração MySQL com segredo cifrado', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const credentialModel = definePluggyCredentialModel(sequelize)
  const credentialItemModel = definePluggyCredentialItemModel(sequelize)
  const webhookEventModel = definePluggyWebhookEventModel(sequelize)
  const deliveryRawModel = definePluggyWebhookDeliveryRawModel(sequelize)

  const credentialEncryptionKey = randomBytes(32).toString('base64')
  const credentialIds: number[] = []
  const itemIds: string[] = []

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
  })

  function buildDbImpl() {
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
      webhookSigningSecrets: {},
      requestId: randomUUID(),
    } as unknown as AppContainer

    const mutable = container as unknown as Record<string, unknown>
    mutable.pluggyCredentialRep = new PluggyCredentialRep(container)
    mutable.pluggyCredentialItemRep = new PluggyCredentialItemRep(container)
    mutable.pluggyWebhookEventRep = new PluggyWebhookEventRep(container)
    mutable.pluggyWebhookDeliveryRawRep = new PluggyWebhookDeliveryRawRep(container)
    mutable.pluggyItemCredentialResolver = new PluggyItemCredentialResolver(container)

    return { impl: new AcceptPluggyWebhookImpl(container), container }
  }

  async function seedCredential(
    container: AppContainer,
    secret: string | undefined,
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

    if (secret !== undefined) {
      await credentialRep.saveWebhook(credentialId, {
        secret,
        webhookId: randomUUID(),
        url: 'https://pluggy-connector.example.com/webhooks/pluggy',
        event: 'all',
      })
    }

    const itemId = randomUUID()
    itemIds.push(itemId)
    await new PluggyCredentialItemRep(container).linkItem(credentialId, itemId)

    return { itemId, clientId }
  }

  afterEach(async () => {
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

  it('autentica item vinculado com segredo cifrado e distingue falta de vínculo, falta de segredo e divergência', async () => {
    const { impl, container } = buildDbImpl()
    const { itemId, clientId } = await seedCredential(container, 'segredo-certo')
    const rawBody = Buffer.from('{}', 'utf8')

    await expect(
      impl.authenticateItemNotification({
        itemId,
        clientId,
        providedSecret: 'segredo-certo',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: true, hmac: 'NOT_REQUIRED' })

    await expect(
      impl.authenticateItemNotification({
        itemId,
        clientId,
        providedSecret: '',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CONNECTOR_SECRET_MISSING' })

    await expect(
      impl.authenticateItemNotification({
        itemId,
        clientId,
        providedSecret: 'segredo-errado',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'CONNECTOR_SECRET_MISMATCH' })

    await expect(
      impl.authenticateItemNotification({
        itemId: randomUUID(),
        clientId,
        providedSecret: 'segredo-certo',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'ITEM_NOT_LINKED' })

    const unprovisioned = await seedCredential(container, undefined)
    await expect(
      impl.authenticateItemNotification({
        itemId: unprovisioned.itemId,
        clientId: unprovisioned.clientId,
        providedSecret: 'qualquer',
        rawBody,
        signatureHeader: '',
        hmac: 'NOT_REQUIRED',
      }),
    ).resolves.toEqual({ ok: false, hmac: 'NOT_REQUIRED', reason: 'WEBHOOK_NOT_PROVISIONED' })
  })
})
