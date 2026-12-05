import type { NextFunction, Response } from 'express'
import type { ScopedRequest } from './request-scope.middleware.js'

const MAX_HEADER_LOG_LENGTH = 255

// Emite `HTTP request started` e `HTTP request finished` correlacionados pelo `uuid` já gravado no
// logger do escopo (`createRequestScopeMiddleware`), espelhando os nomes do `oplab-radar-api` mas com
// campos explícitos — nunca despeja `req`/`res`, headers completos, query string (`req.path` em vez
// de `req.originalUrl`) ou corpo bruto.
export function createHttpLoggerMiddleware() {
  return function logHttpRequest(req: ScopedRequest, res: Response, next: NextFunction): void {
    const logger = req.container?.resolve('logger')
    if (!logger) {
      next()
      return
    }

    const startedAt = Date.now()
    const sourceIp = req.ip
    const forwardedFor = normalizeHeader(req.headers['x-forwarded-for'])
    const userAgent = normalizeHeader(req.headers['user-agent'])

    logger.info('HTTP request started', {
      method: req.method,
      path: req.path,
      ...(sourceIp ? { sourceIp } : {}),
      ...(forwardedFor ? { forwardedFor } : {}),
      ...(userAgent ? { userAgent } : {}),
    })

    res.on('finish', () => {
      const durationMs = Math.max(0, Date.now() - startedAt)
      const routePath: unknown = (req.route as { path?: unknown } | undefined)?.path
      const route = typeof routePath === 'string' ? routePath : 'unmatched'

      logger.info('HTTP request finished', {
        method: req.method,
        path: req.path,
        route,
        status: res.statusCode,
        durationMs,
        ...(sourceIp ? { sourceIp } : {}),
        ...(forwardedFor ? { forwardedFor } : {}),
        ...(userAgent ? { userAgent } : {}),
      })
    })

    next()
  }
}

function normalizeHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value.join(', ') : value
  if (typeof raw !== 'string') {
    return undefined
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return undefined
  }
  return trimmed.slice(0, MAX_HEADER_LOG_LENGTH)
}
