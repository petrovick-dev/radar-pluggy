import { describe, expect, it } from 'vitest'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { AcceptPluggyWebhookInteractor } from '../../../../src/interactors/pluggy-webhook/accept/accept-pluggy-webhook.interactor.js'
import type {
  AcceptPluggyWebhookGateway,
  AcceptPluggyWebhookInput,
  RecordDeliveryArrivalParams,
  WebhookDeliveryReason,
  WebhookHmacStatus,
} from '../../../../src/interactors/pluggy-webhook/accept/accept-pluggy-webhook.types.js'

const ITEM_ID = '00000000-0000-0000-0000-000000000001'
const CLIENT_ID = '5c9b2be3-5b13-4dcc-83e0-c1a4da31a607'

function buildInput(
  payload: unknown = {
    eventId: 'evt-1',
    itemId: ITEM_ID,
    event: 'item/updated',
    clientId: CLIENT_ID,
    triggeredBy: 'SYNC',
  },
  overrides: Partial<AcceptPluggyWebhookInput> = {},
): AcceptPluggyWebhookInput {
  const rawBody = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(JSON.stringify(payload), 'utf8')
  return {
    rawBody,
    signatureHeader: 't=1700000000,v1=abcd',
    sourceIp: '52.67.145.81',
    forwardedFor: '52.67.145.81',
    userAgent: 'Pluggy/1.0',
    ...overrides,
  }
}

function buildGateway(overrides: Partial<AcceptPluggyWebhookGateway> = {}) {
  const arrivals: RecordDeliveryArrivalParams[] = []
  const outcomes: Array<{
    deliveryId: number
    hmac: WebhookHmacStatus
    reason: WebhookDeliveryReason
    httpStatus: number
  }> = []
  const enqueued: Array<{ eventId: string; itemId: string; event: string }> = []
  const infoLogs: Array<{ message: string; extra: unknown }> = []
  const warnLogs: Array<{ message: string; extra: unknown }> = []
  const errorLogs: Array<{ message: string; extra: unknown }> = []
  let itemAuthCalls = 0

  const gateway: AcceptPluggyWebhookGateway = {
    addContext: () => {},
    logInfo: (message, extra) => {
      infoLogs.push({ message, extra })
    },
    logWarn: (message, extra) => {
      warnLogs.push({ message, extra })
    },
    logError: (message, extra) => {
      errorLogs.push({ message, extra })
    },
    recordDeliveryArrival: async (input) => {
      arrivals.push(input)
      return 91
    },
    recordDeliveryOutcome: async (deliveryId, outcome) => {
      outcomes.push({ deliveryId, ...outcome })
    },
    verifyApplicationSignature: () => ({ ok: true, hmac: 'VALID' }),
    authenticateItemNotification: async ({ hmac }) => {
      itemAuthCalls++
      return { ok: true, hmac }
    },
    authenticateItemlessNotification: async ({ hmac }) => ({ ok: true, hmac }),
    enqueueEvent: async (input) => {
      enqueued.push(input)
      return { alreadyKnown: false }
    },
    ...overrides,
  }

  return {
    gateway,
    arrivals,
    outcomes,
    enqueued,
    infoLogs,
    warnLogs,
    errorLogs,
    getItemAuthCalls: () => itemAuthCalls,
  }
}

const buildInteractor = (gateway: AcceptPluggyWebhookGateway) =>
  new AcceptPluggyWebhookInteractor({ acceptPluggyWebhookImpl: gateway } as unknown as AppContainer)

describe('AcceptPluggyWebhookInteractor', () => {
  it('audita antes da validação, enfileira entrega válida e registra ACCEPTED em info com status 202', async () => {
    const { gateway, arrivals, outcomes, enqueued, infoLogs, errorLogs } = buildGateway()

    const result = await buildInteractor(gateway).execute(buildInput())

    expect(arrivals).toHaveLength(1)
    expect(result.data).toEqual({ outcome: 'ENQUEUED', alreadyKnown: false })
    expect(enqueued).toEqual([{ eventId: 'evt-1', itemId: ITEM_ID, event: 'item/updated' }])
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'VALID', reason: 'ACCEPTED', httpStatus: 202 }])
    expect(infoLogs).toHaveLength(1)
    expect(infoLogs[0]?.extra).toMatchObject({
      reason: 'ACCEPTED',
      hmac: 'VALID',
      httpStatus: 202,
      alreadyKnown: false,
      deliveryId: 91,
    })
    expect(errorLogs).toEqual([])
  })

  it('marca reentrega do mesmo eventId como ALREADY_KNOWN em info com status 202', async () => {
    const { gateway, outcomes, infoLogs } = buildGateway({
      enqueueEvent: async () => ({ alreadyKnown: true }),
    })

    const result = await buildInteractor(gateway).execute(buildInput())

    expect(result.data).toEqual({ outcome: 'ENQUEUED', alreadyKnown: true })
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'VALID', reason: 'ALREADY_KNOWN', httpStatus: 202 }])
    expect(infoLogs[0]?.extra).toMatchObject({ reason: 'ALREADY_KNOWN', alreadyKnown: true })
  })

  it('audita corpo com JSON malformado antes da validação e recusa com PAYLOAD_MALFORMED em error (503)', async () => {
    const { gateway, arrivals, outcomes, enqueued, warnLogs, errorLogs } = buildGateway()

    const result = await buildInteractor(gateway).execute(buildInput('{nao-eh-json'))

    expect(arrivals).toHaveLength(1)
    expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'NOT_CHECKED', reason: 'PAYLOAD_MALFORMED', httpStatus: 503 }])
    expect(enqueued).toEqual([])
    expect(warnLogs).toEqual([])
    expect(errorLogs).toHaveLength(1)
    expect(errorLogs[0]?.extra).toMatchObject({
      reason: 'PAYLOAD_MALFORMED',
      hmac: 'NOT_CHECKED',
      httpStatus: 503,
      deliveryId: 91,
    })
  })

  it('recusa assinatura HMAC inválida ANTES de consultar vínculo do item e loga SIGNATURE_INVALID em error', async () => {
    const { gateway, outcomes, enqueued, errorLogs, getItemAuthCalls } = buildGateway({
      verifyApplicationSignature: () => ({ ok: false, hmac: 'INVALID', reason: 'SIGNATURE_INVALID' }),
    })

    const result = await buildInteractor(gateway).execute(buildInput())

    expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(getItemAuthCalls()).toBe(0)
    expect(enqueued).toEqual([])
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'INVALID', reason: 'SIGNATURE_INVALID', httpStatus: 503 }])
    expect(errorLogs[0]?.extra).toMatchObject({ reason: 'SIGNATURE_INVALID', hmac: 'INVALID', httpStatus: 503 })
  })

  it('evento connector/status_updated autenticado encerra com IGNORED (204) em info sem enfileirar', async () => {
    const { gateway, outcomes, enqueued, infoLogs, errorLogs } = buildGateway()

    const result = await buildInteractor(gateway).execute(
      buildInput({ eventId: 'evt-conn-1', event: 'connector/status_updated', clientId: CLIENT_ID }),
    )

    expect(result.data).toEqual({ outcome: 'IGNORED' })
    expect(enqueued).toEqual([])
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'VALID', reason: 'EVENT_IGNORED', httpStatus: 204 }])
    expect(infoLogs[0]?.extra).toMatchObject({ reason: 'EVENT_IGNORED', httpStatus: 204, deliveryId: 91 })
    expect(errorLogs).toEqual([])
  })

  it('evento connector/status_updated não autenticado recusa com 503 em error sem ignorar', async () => {
    const { gateway, outcomes, enqueued, infoLogs, errorLogs } = buildGateway({
      verifyApplicationSignature: () => ({ ok: true, hmac: 'NOT_REQUIRED' }),
      authenticateItemlessNotification: async () => ({
        ok: false,
        hmac: 'NOT_REQUIRED',
        reason: 'CREDENTIAL_NOT_FOUND',
      }),
    })

    const result = await buildInteractor(gateway).execute(
      buildInput({ eventId: 'evt-conn-1', event: 'connector/status_updated', clientId: CLIENT_ID }),
    )

    expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(enqueued).toEqual([])
    expect(infoLogs).toEqual([])
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'NOT_REQUIRED', reason: 'CREDENTIAL_NOT_FOUND', httpStatus: 503 }])
    expect(errorLogs[0]?.extra).toMatchObject({
      reason: 'CREDENTIAL_NOT_FOUND',
      hmac: 'NOT_REQUIRED',
      httpStatus: 503,
    })
  })

  it('recusa com PAYLOAD_INCOMPLETE antes de autenticar vínculo quando falta event ou eventId', async () => {
    let itemlessAuthCalls = 0
    const missingEventId = buildGateway({
      authenticateItemlessNotification: async ({ hmac }) => {
        itemlessAuthCalls++
        return { ok: true, hmac }
      },
    })
    const resNoEventId = await buildInteractor(missingEventId.gateway).execute(
      buildInput({ eventId: '   ', event: 'connector/status_updated', clientId: CLIENT_ID }),
    )
    expect(resNoEventId.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(itemlessAuthCalls).toBe(0)
    expect(missingEventId.outcomes).toEqual([
      { deliveryId: 91, hmac: 'VALID', reason: 'PAYLOAD_INCOMPLETE', httpStatus: 503 },
    ])

    const missingEvent = buildGateway()
    const resNoEvent = await buildInteractor(missingEvent.gateway).execute(
      buildInput({ eventId: 'evt-1', event: '', itemId: ITEM_ID, clientId: CLIENT_ID }),
    )
    expect(resNoEvent.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(missingEvent.getItemAuthCalls()).toBe(0)
    expect(missingEvent.outcomes).toEqual([
      { deliveryId: 91, hmac: 'VALID', reason: 'PAYLOAD_INCOMPLETE', httpStatus: 503 },
    ])
  })

  it('propaga hmac efetivo devolvido por authenticateItemNotification quando clientId vem omitido no payload', async () => {
    const promoted = buildGateway({
      verifyApplicationSignature: () => ({ ok: true, hmac: 'NOT_REQUIRED' }),
      authenticateItemNotification: async () => ({ ok: true, hmac: 'VALID' }),
    })
    const okResult = await buildInteractor(promoted.gateway).execute(
      buildInput({ eventId: 'evt-1', itemId: ITEM_ID, event: 'item/updated' }),
    )
    expect(okResult.data).toEqual({ outcome: 'ENQUEUED', alreadyKnown: false })
    expect(promoted.outcomes).toEqual([{ deliveryId: 91, hmac: 'VALID', reason: 'ACCEPTED', httpStatus: 202 }])
    expect(promoted.infoLogs[0]?.extra).toMatchObject({ hmac: 'VALID', reason: 'ACCEPTED' })

    const rejected = buildGateway({
      verifyApplicationSignature: () => ({ ok: true, hmac: 'NOT_REQUIRED' }),
      authenticateItemNotification: async () => ({
        ok: false,
        hmac: 'MISSING',
        reason: 'SIGNATURE_MISSING',
      }),
    })
    const errResult = await buildInteractor(rejected.gateway).execute(
      buildInput({ eventId: 'evt-1', itemId: ITEM_ID, event: 'item/updated' }),
    )
    expect(errResult.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(rejected.outcomes).toEqual([
      { deliveryId: 91, hmac: 'MISSING', reason: 'SIGNATURE_MISSING', httpStatus: 503 },
    ])
    expect(rejected.errorLogs[0]?.extra).toMatchObject({ hmac: 'MISSING', reason: 'SIGNATURE_MISSING' })
  })

  it('evento de item sem itemId recusa com PAYLOAD_INCOMPLETE em error (503)', async () => {
    const { gateway, outcomes, enqueued, errorLogs } = buildGateway()

    const result = await buildInteractor(gateway).execute(
      buildInput({ eventId: 'evt-1', event: 'item/updated', clientId: CLIENT_ID }),
    )

    expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
    expect(enqueued).toEqual([])
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'VALID', reason: 'PAYLOAD_INCOMPLETE', httpStatus: 503 }])
    expect(errorLogs[0]?.extra).toMatchObject({ reason: 'PAYLOAD_INCOMPLETE', httpStatus: 503 })
    expect((errorLogs[0]?.extra as { err?: unknown })?.err).toBe(result.error)
  })

  it('propaga cada motivo de recusa de vínculo/credencial como error (503) sem usar warn', async () => {
    const reasons: WebhookDeliveryReason[] = [
      'ITEM_NOT_LINKED',
      'CREDENTIAL_NOT_FOUND',
      'CLIENT_ID_MISMATCH',
    ]

    for (const reason of reasons) {
      const { gateway, outcomes, warnLogs, errorLogs, enqueued } = buildGateway({
        authenticateItemNotification: async () => ({ ok: false, hmac: 'NOT_REQUIRED', reason }),
        verifyApplicationSignature: () => ({ ok: true, hmac: 'NOT_REQUIRED' }),
      })

      const result = await buildInteractor(gateway).execute(buildInput())

      expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_NOT_ACCEPTED')
      expect(enqueued).toEqual([])
      expect(warnLogs).toEqual([])
      expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'NOT_REQUIRED', reason, httpStatus: 503 }])
      expect(errorLogs[0]?.extra).toMatchObject({ reason, hmac: 'NOT_REQUIRED', httpStatus: 503 })
    }
  })

  it('se o insert inicial da auditoria falhar, devolve erro retentável sem enfileirar', async () => {
    const { gateway, outcomes, enqueued, errorLogs } = buildGateway({
      recordDeliveryArrival: async () => {
        throw new Error('banco indisponivel')
      },
    })

    const result = await buildInteractor(gateway).execute(buildInput())

    expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_ACCEPT_FAILED')
    expect(enqueued).toEqual([])
    expect(outcomes).toEqual([])
    expect(errorLogs[0]?.extra).toMatchObject({ reason: 'INTERNAL_FAILURE', httpStatus: 503 })
  })

  it('se a fila falhar depois da auditoria inicial, grava INTERNAL_FAILURE (503) na linha auditada', async () => {
    const { gateway, outcomes, errorLogs } = buildGateway({
      enqueueEvent: async () => {
        throw new Error('deadlock')
      },
    })

    const result = await buildInteractor(gateway).execute(buildInput())

    expect(result.error?.errorType).toBe('PLUGGY_WEBHOOK_ACCEPT_FAILED')
    expect(outcomes).toEqual([{ deliveryId: 91, hmac: 'VALID', reason: 'INTERNAL_FAILURE', httpStatus: 503 }])
    expect(errorLogs[0]?.extra).toMatchObject({ reason: 'INTERNAL_FAILURE', deliveryId: 91 })
  })
})
