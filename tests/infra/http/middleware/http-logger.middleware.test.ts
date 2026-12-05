import { EventEmitter } from 'node:events'
import type { Response } from 'express'
import { describe, expect, it } from 'vitest'
import type { AppContainerInstance } from '../../../../src/infra/bootstrap/register.js'
import { createHttpLoggerMiddleware } from '../../../../src/infra/http/middleware/http-logger.middleware.js'
import type { ScopedRequest } from '../../../../src/infra/http/middleware/request-scope.middleware.js'
import { createLogger } from '../../../../src/infra/tools/log/logger.js'

describe('createHttpLoggerMiddleware', () => {
  it('emite HTTP request started e HTTP request finished com o mesmo uuid e sem vazar query string ou headers sensíveis', () => {
    const lines: string[] = []
    const logger = createLogger((_level, line) => {
      lines.push(line)
    })
    logger.addContext({ uuid: '11111111-2222-3333-4444-555555555555' })

    const req = {
      method: 'POST',
      path: '/webhooks/pluggy',
      originalUrl: '/webhooks/pluggy?token=segredo-na-query',
      ip: '52.67.145.81',
      route: { path: '/webhooks/pluggy' },
      headers: {
        'x-forwarded-for': '52.67.145.81',
        'user-agent': 'Pluggy/1.0',
        'x-pluggy-connector-secret': 'segredo-super-confidencial',
        'x-pluggy-signature': 't=1700000000,v1=assinatura-secreta',
      },
      container: {
        resolve: () => logger,
      } as unknown as AppContainerInstance,
    } as unknown as ScopedRequest

    const emitter = new EventEmitter()
    const res = Object.assign(emitter, { statusCode: 202 }) as unknown as Response

    let nextCalled = false
    createHttpLoggerMiddleware()(req, res, () => {
      nextCalled = true
    })

    expect(nextCalled).toBe(true)
    expect(lines).toHaveLength(1)

    emitter.emit('finish')
    expect(lines).toHaveLength(2)

    const started = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
    const finished = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>

    expect(started).toMatchObject({
      level: 'info',
      message: 'HTTP request started',
      uuid: '11111111-2222-3333-4444-555555555555',
      extra: {
        method: 'POST',
        path: '/webhooks/pluggy',
        sourceIp: '52.67.145.81',
        forwardedFor: '52.67.145.81',
        userAgent: 'Pluggy/1.0',
      },
    })

    expect(finished).toMatchObject({
      level: 'info',
      message: 'HTTP request finished',
      uuid: '11111111-2222-3333-4444-555555555555',
      extra: {
        method: 'POST',
        path: '/webhooks/pluggy',
        route: '/webhooks/pluggy',
        status: 202,
        sourceIp: '52.67.145.81',
      },
    })
    expect(typeof (finished.extra as { durationMs?: unknown }).durationMs).toBe('number')

    const combined = lines.join('\n')
    expect(combined).not.toContain('segredo-na-query')
    expect(combined).not.toContain('segredo-super-confidencial')
    expect(combined).not.toContain('assinatura-secreta')
  })
})
