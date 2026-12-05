import type { NextFunction, Request, Response } from 'express'
import type { AppContainerInstance } from '../../bootstrap/register.js'
import { createScope } from '../../bootstrap/scope.js'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Um escopo de container por request — mesmo papel do `request-id.ts` no `oplab-radar-api`. É o que
// dá a cada requisição o seu próprio detentor de transação e o seu próprio logger com contexto:
// duas requisições simultâneas nunca compartilham transação (ver `bootstrap/scope.ts`).
export interface ScopedRequest extends Request {
  container?: AppContainerInstance
}

export function createRequestScopeMiddleware(container: AppContainerInstance) {
  return function attachRequestScope(req: ScopedRequest, _res: Response, next: NextFunction): void {
    const headerValue = req.headers['x-request-id']
    // `/webhooks/pluggy` é entrada pública não autenticada por sessão: nunca confia em `x-request-id`
    // enviado pelo chamador para impedir forja ou colisão de `uuid` entre OpenSearch e
    // `radar_pluggy_webhook_delivery_raw`. Nas demais rotas, aceita apenas UUID bem formado.
    const trustedRequestId =
      req.path !== '/webhooks/pluggy' && typeof headerValue === 'string' && UUID_PATTERN.test(headerValue)
        ? headerValue
        : undefined
    req.container = createScope(container, trustedRequestId)
    next()
  }
}
