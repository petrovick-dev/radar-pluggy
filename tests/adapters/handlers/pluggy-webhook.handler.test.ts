import type { Request, Response } from 'express'
import { describe, expect, it } from 'vitest'
import { createPluggyWebhookHandler } from '../../../src/adapters/handlers/pluggy-webhook.handler.js'
import type { AppContainerInstance } from '../../../src/infra/bootstrap/register.js'
import type { ScopedRequest } from '../../../src/infra/http/middleware/request-scope.middleware.js'
import type { AcceptPluggyWebhookOutput } from '../../../src/interactors/pluggy-webhook/accept/accept-pluggy-webhook.types.js'
import { ApplicationError } from '../../../src/shared/application-error.js'

const ITEM_ID = '00000000-0000-0000-0000-000000000001'

function buildResponse() {
  const sent: { status?: number; body?: unknown; ended?: boolean } = {}
  const res = {
    status(code: number) {
      sent.status = code
      return this
    },
    json(body: unknown) {
      sent.body = body
      return this
    },
    end() {
      sent.ended = true
      return this
    },
  } as unknown as Response
  return { res, sent }
}

function buildRequest(output: AcceptPluggyWebhookOutput, secret = 'segredo'): Request & ScopedRequest {
  return {
    ip: '52.67.145.81',
    headers: {
      'x-pluggy-connector-secret': secret,
      'x-pluggy-signature': 't=1700000000,v1=abcd',
      'x-forwarded-for': '52.67.145.81',
      'user-agent': 'Pluggy/1.0',
    },
    body: Buffer.from(JSON.stringify({ eventId: 'evt-1', itemId: ITEM_ID, event: 'item/updated' }), 'utf8'),
    container: { resolve: () => ({ execute: async () => output }) },
  } as unknown as Request & ScopedRequest
}

const container = {} as AppContainerInstance

describe('createPluggyWebhookHandler', () => {
  it('responde 202 somente para evento ENQUEUED e dispara a drenagem após a resposta', async () => {
    const order: string[] = []
    const { res, sent } = buildResponse()
    const handler = createPluggyWebhookHandler(container, () => {
      order.push('drain')
    })

    const originalJson = res.json.bind(res)
    res.json = ((body: unknown) => {
      order.push('respondeu')
      return originalJson(body)
    }) as Response['json']

    await handler(buildRequest({ data: { outcome: 'ENQUEUED', alreadyKnown: false } }), res)

    expect(sent.status).toBe(202)
    expect(sent.body).toEqual({ data: { accepted: true, alreadyKnown: false } })
    expect(order).toEqual(['respondeu', 'drain'])
  })

  it('reentrega já conhecida também responde 202', async () => {
    const { res, sent } = buildResponse()
    const handler = createPluggyWebhookHandler(container, () => {})

    await handler(buildRequest({ data: { outcome: 'ENQUEUED', alreadyKnown: true } }), res)

    expect(sent.status).toBe(202)
    expect(sent.body).toEqual({ data: { accepted: true, alreadyKnown: true } })
  })

  it('evento IGNORED autenticado responde 204 sem corpo e sem disparar drenagem', async () => {
    let drained = false
    const { res, sent } = buildResponse()
    const handler = createPluggyWebhookHandler(container, () => {
      drained = true
    })

    await handler(buildRequest({ data: { outcome: 'IGNORED' } }), res)

    expect(sent.status).toBe(204)
    expect(sent.ended).toBe(true)
    expect(sent.body).toBeUndefined()
    expect(drained).toBe(false)
  })

  it('toda recusa ou falha responde 503 uniforme para permitir reentrega pela Pluggy sem vazar causa interna', async () => {
    const errors = [
      new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED', { reason: 'SIGNATURE_INVALID' }),
      new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED', { reason: 'ITEM_NOT_LINKED' }),
      new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED', { reason: 'PAYLOAD_INCOMPLETE' }),
      new ApplicationError('PLUGGY_CREDENTIAL_ENCRYPTION_KEY_MISSING'),
      new ApplicationError('PLUGGY_WEBHOOK_ACCEPT_FAILED'),
    ]

    for (const error of errors) {
      let drained = false
      const { res, sent } = buildResponse()
      const handler = createPluggyWebhookHandler(container, () => {
        drained = true
      })

      await handler(buildRequest({ error }), res)

      expect(sent.status).toBe(503)
      expect(sent.body).toEqual({ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' })
      expect(drained).toBe(false)
    }
  })

  it('cookie de sessão de usuário não substitui o segredo do webhook', async () => {
    let received: { providedSecret?: string } = {}
    const { res, sent } = buildResponse()
    const handler = createPluggyWebhookHandler(container, () => {})

    const req = {
      headers: { cookie: `radar_session=${'a'.repeat(64)}` },
      body: Buffer.from('{}', 'utf8'),
      container: {
        resolve: () => ({
          execute: async (input: { providedSecret?: string }) => {
            received = input
            return { error: new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED') }
          },
        }),
      },
    } as unknown as Request & ScopedRequest

    await handler(req, res)

    expect(received.providedSecret).toBe('')
    expect(sent.status).toBe(503)
  })

  it('exceção inesperada no escopo responde 503 controlado sem stack trace', async () => {
    const { res, sent } = buildResponse()
    const handler = createPluggyWebhookHandler(container, () => {})

    const req = {
      headers: {},
      body: Buffer.alloc(0),
      container: {
        resolve: () => {
          throw new Error('registro ausente')
        },
      },
    } as unknown as Request & ScopedRequest

    await handler(req, res)

    expect(sent.status).toBe(503)
    expect(sent.body).toEqual({ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' })
  })
})
