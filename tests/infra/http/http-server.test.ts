import { createHmac } from 'node:crypto'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createHttpServer } from '../../../src/infra/http/http-server.js'
import type { AppContainerInstance } from '../../../src/infra/bootstrap/register.js'
import type { RegisterPluggyCredentialOutput } from '../../../src/interactors/pluggy-credential/register/register-pluggy-credential.types.js'
import type {
  CheckPluggyCredentialOutput,
  CredentialStatusItem,
} from '../../../src/interactors/pluggy-credential/check/check-pluggy-credential.types.js'
import type { CheckHealthOutput } from '../../../src/interactors/health/check/check-health.types.js'
import type {
  AcceptPluggyWebhookInput,
  AcceptPluggyWebhookOutput,
} from '../../../src/interactors/pluggy-webhook/accept/accept-pluggy-webhook.types.js'
import { createLogger } from '../../../src/infra/tools/log/logger.js'
import { ApplicationError } from '../../../src/shared/application-error.js'

const SECRET = 'a-secret-with-at-least-32-characters!!'

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

function signToken(payload: Record<string, unknown>): string {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(JSON.stringify(payload))
  const signature = createHmac('sha256', SECRET).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${signature}`
}

const validToken = signToken({ sub: 'usuario-exemplo', exp: Math.floor(Date.now() / 1000) + 3600 })

// Prova que a rota registrada em createHttpServer é alcançável por uma chamada HTTP real, de ponta a
// ponta (Express + express.json() + middleware de escopo + middleware de autenticação + o handler) —
// não só que o handler funciona isolado.
describe('createHttpServer', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()))
      server = undefined
    }
  })

  // Container falso com o mínimo que as rotas resolvem do escopo: o repositório de pessoa que o
  // middleware de autenticação usa e o caso de uso de cadastro. Nenhum banco é tocado.
  function fakeContainer(options: {
    personId?: number | undefined
    register?: () => Promise<RegisterPluggyCredentialOutput>
    checkHealth?: () => Promise<CheckHealthOutput>
    checkCredential?: () => Promise<CheckPluggyCredentialOutput>
    acceptWebhook?: (input: AcceptPluggyWebhookInput) => Promise<AcceptPluggyWebhookOutput>
    logLines?: string[]
  }): AppContainerInstance {
    const scopedValues: Record<string, unknown> = {}
    const logger = options.logLines
      ? createLogger((_level, line) => {
          options.logLines?.push(line)
        })
      : { addContext: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    const registrations: Record<string, unknown> = {
      logger,
      personRep: { findIdByUsername: async () => ('personId' in options ? options.personId : 1) },
      registerPluggyCredentialInteractor: {
        execute: options.register ?? (async () => ({ data: { credentialId: 9 } })),
      },
      checkHealthInteractor: { execute: options.checkHealth ?? (async () => ({ data: { running: true } })) },
      checkPluggyCredentialInteractor: { execute: options.checkCredential ?? (async () => ({ data: { items: [] } })) },
      acceptPluggyWebhookInteractor: {
        execute: options.acceptWebhook ?? (async () => ({ data: { outcome: 'ENQUEUED', alreadyKnown: false } })),
      },
      // Pré-carga do cadastro (tasks.md 7.5): dispara `runPluggyItemIngestion` em background depois
      // do 201 — nenhum destes precisa fazer nada de verdade aqui, só não lançar.
      pluggyItemIngestionLeaseRep: {
        tryAcquire: async () => 1,
        renew: async () => true,
        release: async () => true,
      },
      syncPluggyPositionInteractor: { execute: async () => ({ data: { synced: false, positionsSynced: 0, loansSynced: 0 } }) },
      loadPluggyHistoryInteractor: {
        execute: async () => ({ data: { loaded: false, sourcesScanned: 0, transactionsObserved: 0, sourcesRefused: [] } }),
      },
    }
    const scope = {
      register: (values: Record<string, { resolve?: () => unknown }>) => {
        for (const [key, resolver] of Object.entries(values)) {
          scopedValues[key] = typeof resolver?.resolve === 'function' ? resolver.resolve() : resolver
        }
      },
      resolve: (key: string) => (key in scopedValues ? scopedValues[key] : registrations[key]),
    }
    // Awilix de verdade resolve `.scoped()` direto da raiz sem lançar (a raiz é o escopo mais
    // externo) — `drainInBackground`/`syncPluggyPositionInBackground`/o disparo de pré-carga usam
    // exatamente essa chamada (`container.resolve(...)` no callback, nunca um escopo próprio, porque
    // aquele escopo de requisição já terminou — arquitetura-camadas 2.2.1). O fake precisa do mesmo
    // comportamento na raiz, não só dentro de `createScope()`.
    return { createScope: () => scope, resolve: (key: string) => registrations[key] } as unknown as AppContainerInstance
  }

  function listen(container: AppContainerInstance) {
    const app = createHttpServer({ jwtSecret: SECRET, container })
    return new Promise<number>((resolve) => {
      server = app.listen(0, () => {
        const address = server?.address()
        resolve(typeof address === 'object' && address ? address.port : 0)
      })
    })
  }

  it('GET /healthcheck responde 200 sem Authorization — é a plataforma quem chama, não um titular', async () => {
    const port = await listen(fakeContainer({}))

    const response = await fetch(`http://127.0.0.1:${port}/healthcheck`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ running: true })
  })

  it('GET /healthcheck com banco indisponível responde 503, nunca 200', async () => {
    const port = await listen(
      fakeContainer({
        checkHealth: async () => ({ error: new ApplicationError('PLUGGY_CONNECTOR_DATABASE_UNAVAILABLE') }),
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/healthcheck`)

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ errorType: 'PLUGGY_CONNECTOR_DATABASE_UNAVAILABLE' })
  })

  it('POST /credentials sem Authorization responde 401, sem chamar o interactor', async () => {
    let called = false
    const port = await listen(
      fakeContainer({
        register: async () => {
          called = true
          return { data: { credentialId: 9 } }
        },
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'client-1', clientSecret: 'segredo', itemId: 'item-1' }),
    })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ errorType: 'PLUGGY_CONNECTOR_UNAUTHORIZED' })
    expect(called).toBe(false)
  })

  it('POST /credentials com token válido cadastra e responde 201 com o id', async () => {
    const port = await listen(fakeContainer({}))

    const response = await fetch(`http://127.0.0.1:${port}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${validToken}` },
      body: JSON.stringify({ clientId: 'client-1', clientSecret: 'segredo', itemId: 'item-1' }),
    })

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ id: 9 })
  })

  it('POST /credentials sem itemId responde 400 nomeando o campo, via requisição HTTP real', async () => {
    const port = await listen(
      fakeContainer({
        register: async () => ({
          error: new ApplicationError('PLUGGY_CREDENTIAL_FIELD_MISSING', { field: 'itemId' }),
        }),
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${validToken}` },
      body: JSON.stringify({ clientId: 'client-1', clientSecret: 'segredo' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ errorType: 'PLUGGY_CREDENTIAL_FIELD_MISSING', extras: { field: 'itemId' } })
  })

  it('POST /credentials com JSON malformado responde {errorType} controlado, nunca HTML com stack trace', async () => {
    const port = await listen(fakeContainer({}))

    const response = await fetch(`http://127.0.0.1:${port}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${validToken}` },
      body: '{ isso não é json',
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toContain('application/json')
    const body = await response.text()
    expect(body).not.toContain('SyntaxError')
    expect(body).not.toContain('node_modules')
    expect(JSON.parse(body)).toEqual({ errorType: 'PLUGGY_CONNECTOR_MALFORMED_JSON' })
  })

  it('GET /credentials/status sem Authorization responde 401, sem chamar o interactor', async () => {
    let called = false
    const port = await listen(
      fakeContainer({
        checkCredential: async () => {
          called = true
          return { data: { items: [] } }
        },
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/credentials/status`)

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ errorType: 'PLUGGY_CONNECTOR_UNAUTHORIZED' })
    expect(called).toBe(false)
  })

  it('GET /credentials/status com token e sem credencial responde hasCredential:false', async () => {
    const port = await listen(
      fakeContainer({
        checkCredential: async () => ({
          error: new ApplicationError('PLUGGY_CREDENTIAL_NOT_FOUND_FOR_PERSON', { personId: 1 }),
        }),
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/credentials/status`, {
      headers: { authorization: `Bearer ${validToken}` },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ hasCredential: false })
  })

  it('GET /credentials/status com token e credencial completa responde hasCredential:true com items[]', async () => {
    const unsupported = { supportedByConnector: false }
    const items: CredentialStatusItem[] = [
      {
        itemId: 'item-1',
        connectorId: 201,
        connectorName: 'Banco Exemplo',
        connectorImageUrl: undefined,
        connectorPrimaryColor: undefined,
        connectionStatus: 'CONNECTED',
        lastUpdatedAt: '2026-09-03T00:00:00.000Z',
        nextAutoSyncAt: undefined,
        sources: {
          accounts: { supportedByConnector: true, enabledForItem: true, isUpdated: true, lastUpdatedAt: '2026-09-03T00:00:00.000Z' },
          accountTransactions: { supportedByConnector: true, enabledForItem: true, isUpdated: true, lastUpdatedAt: '2026-09-03T00:00:00.000Z' },
          investments: unsupported,
          investmentTransactions: unsupported,
          loans: unsupported,
        },
      },
    ]
    const port = await listen(fakeContainer({ checkCredential: async () => ({ data: { items } }) }))

    const response = await fetch(`http://127.0.0.1:${port}/credentials/status`, {
      headers: { authorization: `Bearer ${validToken}` },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ hasCredential: true, items })
  })

  it('POST /webhooks/pluggy resolve IP externo via trust proxy = 1, ignora x-request-id externo e entrega Buffer bruto mesmo com JSON malformado', async () => {
    let captured: AcceptPluggyWebhookInput | undefined
    const logLines: string[] = []
    const container = fakeContainer({
      logLines,
      acceptWebhook: async (input) => {
        captured = input
        return { error: new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED', { reason: 'PAYLOAD_MALFORMED' }) }
      },
    })
    const port = await listen(container)
    const callerRequestId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

    const response = await fetch(`http://127.0.0.1:${port}/webhooks/pluggy`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.9, 52.67.145.81',
        'x-request-id': callerRequestId,
      },
      body: '{json-quebrado',
    })

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' })
    expect(Buffer.isBuffer(captured?.rawBody)).toBe(true)
    expect(captured?.rawBody.toString('utf8')).toBe('{json-quebrado')
    expect(captured?.sourceIp).toBe('52.67.145.81')

    const parsedLogs = logLines.map((line) => JSON.parse(line) as { message?: string; uuid?: string })
    expect(parsedLogs.map((entry) => entry.message)).toEqual(['HTTP request started', 'HTTP request finished'])
    expect(parsedLogs[0]?.uuid).toBeDefined()
    expect(parsedLogs[0]?.uuid).toBe(parsedLogs[1]?.uuid)
    expect(parsedLogs[0]?.uuid).not.toBe(callerRequestId)
  })

  it('POST /webhooks/pluggy acima de 16 KB responde 413 controlado e registra HTTP request started/finished', async () => {
    const logLines: string[] = []
    const port = await listen(fakeContainer({ logLines }))

    const response = await fetch(`http://127.0.0.1:${port}/webhooks/pluggy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(17 * 1024),
    })

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ errorType: 'PLUGGY_WEBHOOK_PAYLOAD_TOO_LARGE' })
    const messages = logLines.map((line) => (JSON.parse(line) as { message?: string }).message)
    expect(messages).toEqual(['HTTP request started', 'HTTP request finished'])
  })
})
