import { describe, expect, it } from 'vitest'
import { createLogger } from '../../../../src/infra/tools/log/logger.js'
import { ApplicationError } from '../../../../src/shared/application-error.js'

describe('Logger com allowlist estrita e serialização completa de erros', () => {
  it('filtra campos de contexto mantendo apenas chaves permitidas (sem disparar getters descartados)', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const nextContext: Record<string, unknown> = {
      itemId: 'item-123',
      personId: 42,
      secretPassword: 'super-secret-password',
      get authToken() {
        throw new Error('getter descartado executado')
      },
    }

    expect(() => logger.addContext(nextContext)).not.toThrow()
    logger.info('mensagem de teste')

    const parsed = JSON.parse(output)
    expect(parsed.itemId).toBe('item-123')
    expect(parsed.personId).toBe(42)
    expect(parsed.secretPassword).toBeUndefined()
    expect(parsed.authToken).toBeUndefined()
    expect(output).not.toContain('super-secret-password')
    expect(output).not.toContain('getter descartado executado')
  })

  it('DatabaseError do Sequelize envia name, code, message e stack mantendo sql, parameters e parent redigidos', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const fakeSequelizeError = {
      name: 'SequelizeDatabaseError',
      message: 'Deadlock found when trying to get lock; try restarting transaction',
      stack: 'SequelizeDatabaseError: Deadlock found when trying to get lock\n    at Query.run (mysql/query.js:50:1)',
      sql: 'SELECT * FROM pluggy_connector_accounts WHERE balance = 1234.56 AND secret = "chave_sintetica"',
      parameters: ['1234.56', 'chave_sintetica'],
      parent: { detail: 'detalhe interno do driver mysql' },
      original: { code: 'ER_LOCK_DEADLOCK' },
    }

    logger.error('falha no banco de dados', { err: fakeSequelizeError })

    expect(output).not.toContain('SELECT')
    expect(output).not.toContain('balance')
    expect(output).not.toContain('1234.56')
    expect(output).not.toContain('chave_sintetica')
    expect(output).not.toContain('detalhe interno')

    const parsed = JSON.parse(output)
    expect(parsed.level).toBe('error')
    expect(parsed.message).toBe('falha no banco de dados')
    expect(parsed.extra.error).toEqual({
      name: 'SequelizeDatabaseError',
      code: 'ER_LOCK_DEADLOCK',
      message: 'Deadlock found when trying to get lock; try restarting transaction',
      stack: 'SequelizeDatabaseError: Deadlock found when trying to get lock\n    at Query.run (mysql/query.js:50:1)',
    })
  })

  it('filtra detalhes de ApplicationError mantendo name, errorType, message, stack e details permitidos', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const appError = new ApplicationError('PLUGGY_ITEM_UNAUTHORIZED', {
      itemId: 'item-99',
      personId: 10,
      clientSecret: 'shhh-secret',
      financialBalance: 5000,
    } as unknown as Record<string, unknown>)

    logger.error('acesso não autorizado', { err: appError })

    const parsed = JSON.parse(output)
    expect(parsed.extra.error).toMatchObject({
      name: 'ApplicationError',
      errorType: 'PLUGGY_ITEM_UNAUTHORIZED',
      message: 'PLUGGY_ITEM_UNAUTHORIZED',
      details: {
        itemId: 'item-99',
        personId: 10,
      },
    })
    expect(parsed.extra.error.stack).toContain('ApplicationError: PLUGGY_ITEM_UNAUTHORIZED')
    expect(output).not.toContain('shhh-secret')
    expect(output).not.toContain('financialBalance')
  })

  it('filtra propriedades arbitrárias em extra mantendo apenas allowlist', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    logger.info('progresso', {
      sourcesScanned: 5,
      executionStatus: 'SUCCESS',
      arbitrarySensitiveData: 'nao-deve-aparecer',
    })

    const parsed = JSON.parse(output)
    expect(parsed.extra).toEqual({
      sourcesScanned: 5,
      executionStatus: 'SUCCESS',
    })
    expect(output).not.toContain('nao-deve-aparecer')
  })

  it('permite os metadados explícitos de auditoria do webhook e descarta segredos, assinatura e corpo bruto', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    logger.addContext({
      uuid: 'uuid-1',
      messageType: 'ACCEPT_PLUGGY_WEBHOOK',
      eventId: 'evt-1',
      itemId: 'item-1',
      clientId: 'client-1',
      triggeredBy: 'SYNC',
      sourceIp: '52.67.145.81',
      forwardedFor: '52.67.145.81',
      userAgent: 'Pluggy/1.0',
      providedSecret: 'segredo-nao-pode-sair',
      rawBody: '{"corpo":"bruto"}',
    })

    const err = new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED', { reason: 'ITEM_NOT_LINKED' })
    logger.error('Notificação recusada', {
      err,
      reason: 'ITEM_NOT_LINKED',
      hmac: 'VALID',
      httpStatus: 503,
      deliveryId: 77,
      signatureHeader: 't=1,v1=assinatura-secreta',
    })

    const parsed = JSON.parse(output)
    expect(parsed).toMatchObject({
      level: 'error',
      message: 'Notificação recusada',
      uuid: 'uuid-1',
      messageType: 'ACCEPT_PLUGGY_WEBHOOK',
      eventId: 'evt-1',
      itemId: 'item-1',
      clientId: 'client-1',
      triggeredBy: 'SYNC',
      sourceIp: '52.67.145.81',
      forwardedFor: '52.67.145.81',
      userAgent: 'Pluggy/1.0',
      extra: {
        reason: 'ITEM_NOT_LINKED',
        hmac: 'VALID',
        httpStatus: 503,
        deliveryId: 77,
        error: {
          name: 'ApplicationError',
          errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED',
          message: 'PLUGGY_WEBHOOK_NOT_ACCEPTED',
          details: { reason: 'ITEM_NOT_LINKED' },
        },
      },
    })
    expect(output).not.toContain('segredo-nao-pode-sair')
    expect(output).not.toContain('assinatura-secreta')
    expect(output).not.toContain('{"corpo":"bruto"}')
  })

  it('passar Error diretamente em logger.error normaliza no mesmo schema extra.error com message, stack e cause', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const root = new Error('falha na raiz')
    const wrapper = new Error('erro encapsulador', { cause: root })

    logger.error('erro direto', wrapper)

    const parsed = JSON.parse(output)
    expect(parsed.extra.error).toMatchObject({
      name: 'Error',
      message: 'erro encapsulador',
      cause: {
        name: 'Error',
        message: 'falha na raiz',
      },
    })
    expect(parsed.extra.error.stack).toContain('erro encapsulador')
    expect(parsed.extra.error.cause.stack).toContain('falha na raiz')
  })

  it('protege contra cause circular e limita profundidade da cadeia de causes', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const circular: Error & { cause?: unknown } = new Error('ciclo')
    circular.cause = circular
    logger.error('erro circular', { err: circular })

    const parsedCircular = JSON.parse(output)
    expect(parsedCircular.extra.error.cause).toEqual({ errorType: 'CIRCULAR_ERROR_REFERENCE' })

    const e4 = new Error('nivel 4')
    const e3 = new Error('nivel 3', { cause: e4 })
    const e2 = new Error('nivel 2', { cause: e3 })
    const e1 = new Error('nivel 1', { cause: e2 })
    const e0 = new Error('nivel 0', { cause: e1 })

    logger.error('cadeia profunda', { err: e0 })
    const parsedDeep = JSON.parse(output)
    expect(parsedDeep.extra.error.cause.cause.cause.message).toBe('nivel 3')
    expect(parsedDeep.extra.error.cause.cause.cause.cause).toBeUndefined()
  })

  it('trunca message (>2000) e stack (>8000) e normaliza code numérico para string', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const hugeErr = new Error('x'.repeat(2500)) as Error & { code?: unknown }
    hugeErr.stack = 's'.repeat(8500)
    hugeErr.code = 503

    logger.error('erro grande', { err: hugeErr })
    const parsed = JSON.parse(output)
    expect(parsed.extra.error.code).toBe('503')
    expect(parsed.extra.error.message).toHaveLength(2000 + '...[truncated]'.length)
    expect(parsed.extra.error.stack).toHaveLength(8000 + '...[truncated]'.length)

    const nonFiniteErr = new Error('bad code') as Error & { code?: unknown }
    nonFiniteErr.code = Number.NaN
    logger.error('code não finito', { err: nonFiniteErr })
    expect(JSON.parse(output).extra.error.code).toBeUndefined()
  })

  it('respeita precedência err sobre error sem acionar getter de error, e aceita fallback legado { error }', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const payload = {
      err: new Error('erro principal'),
      get error() {
        throw new Error('getter legado não deveria rodar')
      },
    }

    expect(() => logger.error('precedência', payload)).not.toThrow()
    expect(JSON.parse(output).extra.error.message).toBe('erro principal')

    logger.error('fallback legado', { error: new Error('erro legado') } as never)
    expect(JSON.parse(output).extra.error.message).toBe('erro legado')
  })

  it('resiste a getters que lançam, proxy hostil, objeto plano do SDK, primitivo lançado e err undefined em runtime', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    const hostileErr = {
      get name() {
        throw new Error('boom name')
      },
      get message() {
        throw new Error('boom message')
      },
      get stack() {
        throw new Error('boom stack')
      },
      get cause() {
        throw new Error('boom cause')
      },
      code: 429,
    }
    expect(() => logger.error('getters hostis', { err: hostileErr })).not.toThrow()
    expect(JSON.parse(output).extra.error).toEqual({ name: 'Error', code: '429' })

    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proxy trap')
        },
        has() {
          throw new Error('proxy trap')
        },
      },
    )
    expect(() => logger.error('proxy hostil', hostileProxy as never)).not.toThrow()
    expect(JSON.parse(output).extra.error).toEqual({ errorType: 'UNKNOWN_ERROR' })

    const sdkPlainError = {
      code: 400,
      message: 'INVALID_PARAMETER',
      secretBody: 'token-secreto',
    }
    logger.error('erro plano sdk', { err: sdkPlainError })
    expect(JSON.parse(output).extra.error).toEqual({
      name: 'Error',
      message: 'INVALID_PARAMETER',
      code: '400',
    })
    expect(output).not.toContain('token-secreto')

    logger.error('primitivo lançado', { err: 'falha textual' })
    expect(JSON.parse(output).extra.error).toEqual({
      errorType: 'UNKNOWN_ERROR',
      message: 'falha textual',
    })

    logger.error('sem erro em runtime', { err: undefined })
    expect(JSON.parse(output).extra.error).toEqual({ errorType: 'UNKNOWN_ERROR' })
  })

  it('serializa { err } também quando passado em logger.warn', () => {
    let output = ''
    const logger = createLogger((_level, line) => {
      output = line
    })

    logger.warn('renovação falhou', { itemId: 'item-1', err: new Error('timeout') })

    const parsed = JSON.parse(output)
    expect(parsed.level).toBe('warn')
    expect(parsed.extra).toMatchObject({
      itemId: 'item-1',
      error: {
        name: 'Error',
        message: 'timeout',
      },
    })
    expect(parsed.extra.error.stack).toContain('timeout')
  })
})
