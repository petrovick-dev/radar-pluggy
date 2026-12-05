import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createRegisterPluggyCredentialHandler } from '../../adapters/handlers/register-pluggy-credential.handler.js'
import { checkPluggyCredentialHandler } from '../../adapters/handlers/check-pluggy-credential.handler.js'
import { readPluggyPositionHandler } from '../../adapters/handlers/read-pluggy-position.handler.js'
import { readPluggyAccountHandler } from '../../adapters/handlers/read-pluggy-account.handler.js'
import { readPluggyAccountStatementHandler } from '../../adapters/handlers/read-pluggy-account-statement.handler.js'
import { createAuthenticateMiddleware } from './middleware/authenticate.middleware.js'
import { createRequestScopeMiddleware } from './middleware/request-scope.middleware.js'
import { createHttpBoundaryMiddleware } from './middleware/http-boundary.middleware.js'
import { createHttpLoggerMiddleware } from './middleware/http-logger.middleware.js'
import type { AppContainerInstance } from '../bootstrap/register.js'
import type { Config } from '../config/config.js'
import { createLoadPluggyHistoryHandler } from '../../adapters/handlers/load-pluggy-history.handler.js'
import { createPluggyWebhookHandler } from '../../adapters/handlers/pluggy-webhook.handler.js'
import { reconcilePluggyWebhookHandler } from '../../adapters/handlers/reconcile-pluggy-webhook.handler.js'
import { checkHealthHandler } from '../../adapters/handlers/health.handler.js'
import { drainInBackground } from '../worker/webhook-drainer.js'
import { syncPluggyPositionInBackground } from '../worker/sync-pluggy-position-in-background.js'
import { runPluggyItemIngestion } from '../worker/pluggy-item-ingestion.js'

export interface HttpServerDependencies {
  jwtSecret: string
  corsAllowedOrigins?: readonly string[] | undefined
  sessionIntrospection?: Config['sessionIntrospection'] | undefined
  container: AppContainerInstance
}

// Composition root do Express — mora em `infra/http/`, mesmo agrupamento do `oplab-radar-api`
// (`http-server.ts` + `middleware/` + `routes/`, aqui sem `routes/` porque a rota é montada direto
// neste arquivo). Toda rota autenticada fica atrás do middleware de autenticação — `personId`
// chega da sessão validada pela API (ou do JWT legado durante a migração). Nenhum caso de uso é montado à mão
// aqui: todos saem do escopo da requisição.
export function createHttpServer(deps: HttpServerDependencies): Express {
  const app = express()
  // Um proxy confiável na frente (ingresso HTTP do Railway): faz `req.ip` resolver o IP externo
  // acrescentado pelo proxy em `X-Forwarded-For` em vez do endereço interno `100.64.x`.
  app.set('trust proxy', 1)
  app.use(createHttpBoundaryMiddleware(deps.corsAllowedOrigins ?? []))

  const authenticate = createAuthenticateMiddleware(deps.jwtSecret, deps.sessionIntrospection)
  // Escopo de container e logger HTTP vêm ANTES dos parsers de corpo: até uma requisição recusada por
  // JSON malformado (`400`) ou corpo acima de 16 KB (`413`) recebe `uuid` e emite `HTTP request
  // started`/`finished`.
  app.use(createRequestScopeMiddleware(deps.container))
  app.use(createHttpLoggerMiddleware())

  // Webhook da Pluggy vem ANTES do `express.json()` global: precisa dos bytes brutos originais (até
  // 16 KB) tanto para a auditoria pré-validação em `radar_pluggy_webhook_delivery_raw` (inclusive se o
  // JSON vier malformado) quanto para verificar `X-Pluggy-Signature` sobre `<t>.<rawBody>`.
  app.post(
    '/webhooks/pluggy',
    express.raw({ type: () => true, limit: '16kb' }),
    createPluggyWebhookHandler(deps.container, (container) =>
      drainInBackground(container, 'WEBHOOK', (error) => {
        container.resolve('logger').error('falha ao drenar webhook', { err: error })
      }),
    ),
  )

  app.use(express.json())

  // Sem JWT: é a plataforma (Railway) quem chama, não um titular — `.railway/railway.ts` →
  // `healthcheck`.
  app.get('/healthcheck', checkHealthHandler)

  // Cadastro dispara pré-carga de posição e histórico sem bloquear o `201` (tasks.md 7.5) — mesma
  // coordenação de ingestão do webhook (D16), trigger próprio para distinguir a origem em
  // `radar_pluggy_calls`.
  app.post(
    '/credentials',
    authenticate,
    createRegisterPluggyCredentialHandler(deps.container, (container, itemId) => {
      void runPluggyItemIngestion(container, itemId, 'CREDENTIAL_REGISTRATION_PRELOAD').catch((error: unknown) => {
        container.resolve('logger').error('falha ao pré-carregar item após cadastro de credencial', { err: error, itemId })
      })
    }),
  )

  // Estado de configuração da credencial (expor-status-credencial-pluggy) — front consulta para
  // decidir visibilidade de menus que dependem de credencial já cadastrada.
  app.get('/credentials/status', authenticate, checkPluggyCredentialHandler)

  // Carga histórica manual, só por decisão explícita do titular (tasks.md 6.3). Sincronização de
  // posição dispara em background depois da resposta, em escopo próprio — nunca o da requisição
  // (mesma forma do webhook, container raiz + callback injetado).
  app.post(
    '/items/:itemId/history/load',
    authenticate,
    createLoadPluggyHistoryHandler(deps.container, (container, itemId, leaseGuard, onSettled) =>
      syncPluggyPositionInBackground(
        container,
        itemId,
        (error) => {
          container.resolve('logger').error('falha ao sincronizar posição após carga manual', { err: error, itemId })
        },
        onSettled,
        leaseGuard,
      ),
    ),
  )

  // Portfolio consolidado da pessoa, cruzando todas as instituições Pluggy conectadas — leitura
  // pura do que a sincronização já persistiu (fronteira-pluggy regra 6).
  app.get('/portfolio', authenticate, readPluggyPositionHandler)

  // Contas (depósito e cartão) da pessoa, cruzando instituições — mesma leitura pura.
  app.get('/accounts', authenticate, readPluggyAccountHandler)

  // Extrato de cartão por fatura prevista — nunca por mês civil calculado (fronteira-pluggy,
  // contrato já fixado pelo `oplab-radar-front`).
  app.get('/accounts/:accountId/transactions', authenticate, readPluggyAccountStatementHandler)

  // Provisionar/corrigir webhook de credencial já cadastrada — decisão explícita do titular.
  app.post('/webhooks/pluggy/reconcile', authenticate, reconcilePluggyWebhookHandler)

  // Fronteira de erro do próprio Express: `express.json()` e `express.raw()` lançam antes da rota
  // quando o corpo não é JSON válido ou excede o limite — sem isto, o handler padrão do Express
  // responde HTML com stack trace completo, quebrando o contrato `{ errorType }` esperado. Precisa de
  // 4 parâmetros e vir por último — é assim que o Express reconhece middleware de erro.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err)
      return
    }
    if (isPayloadTooLargeError(err)) {
      res.status(413).json({ errorType: 'PLUGGY_WEBHOOK_PAYLOAD_TOO_LARGE' })
      return
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ errorType: 'PLUGGY_CONNECTOR_MALFORMED_JSON' })
      return
    }
    res.status(500).json({ errorType: 'PLUGGY_CONNECTOR_UNEXPECTED_ERROR' })
  })

  return app
}

function isPayloadTooLargeError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'type' in err && (err as { type: unknown }).type === 'entity.too.large'
}
