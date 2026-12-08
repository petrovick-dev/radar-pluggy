import type { ErrorLogExtra } from '../../../interactors/default/default-gateway.js'
import { ApplicationError } from '../../../shared/application-error.js'

export type { ErrorLogExtra }

// Superfície consumida por DefaultInteractorGatewayImpl e módulos infra.
// Garante que nenhum dado sensível (senhas, segredos, tokens, SQL ou parâmetros de banco)
// seja serializado nos logs através de allowlist estrita de campos e tratamento seguro de erros.
export interface Logger {
  addContext(context: Record<string, unknown>): void
  info(message: string, extra?: unknown): void
  warn(message: string, extra?: unknown): void
  error(message: string, extra: ErrorLogExtra): void
}

export type LogLevel = 'info' | 'warn' | 'error'

// Destino das linhas já sanitizadas. Um por processo (`logWriter` no container): stdout, ou stdout e
// OpenSearch juntos quando `OPENSEARCH_URL` está definida (`tee-log-writer.ts`). `write` é propriedade
// (não método) para poder ser passado solto a `createLogger`.
export interface LogWriter {
  readonly write: (level: LogLevel, line: string) => void
  close(): Promise<void>
}

export const consoleLogWriter: LogWriter = {
  write: (level, line) => {
    if (level === 'error') {
      console.error(line)
      return
    }
    if (level === 'warn') {
      console.warn(line)
      return
    }
    console.log(line)
  },
  close: async () => {},
}

const MAX_MESSAGE_LENGTH = 2000
const MAX_STACK_LENGTH = 8000
const MAX_CAUSE_DEPTH = 3

const ALLOWED_CONTEXT_KEYS = new Set([
  'uuid',
  'requestId',
  'messageType',
  'eventId',
  'itemId',
  'clientId',
  'triggeredBy',
  'credentialId',
  'personId',
  'durationMs',
  'event',
  'produto',
  'sourceIp',
  'forwardedFor',
  'userAgent',
])

const ALLOWED_EXTRA_KEYS = new Set([
  'sourcesScanned',
  'transactionsObserved',
  'sourcesRefused',
  'executionStatus',
  'count',
  'provisioned',
  'updated',
  'failed',
  'errorType',
  'name',
  'code',
  'status',
  'field',
  'credentialId',
  'itemId',
  'personId',
  'method',
  'path',
  'route',
  'durationMs',
  'sourceIp',
  'forwardedFor',
  'userAgent',
  'reason',
  'hmac',
  'httpStatus',
  'alreadyKnown',
  'deliveryId',
  'positionOk',
  'historyOk',
  'scheduleId',
  'investmentId',
])

const ALLOWED_DETAIL_KEYS = new Set([
  'itemId',
  'credentialId',
  'personId',
  'field',
  'status',
  'errorType',
  'reason',
  'scheduleId',
  'investmentId',
  'positionOk',
  'historyOk',
  'requestedPage',
  'receivedPage',
  'expectedTotalPages',
  'receivedTotalPages',
])

function safeHas(obj: object, key: string): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) || key in obj
  } catch {
    return false
  }
}

function safeRead(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error
  } catch {
    return false
  }
}

function safeIsApplicationError(value: unknown): value is ApplicationError {
  try {
    return value instanceof ApplicationError
  } catch {
    return false
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...[truncated]`
}

function toSafeCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return undefined
}

function sanitizeAllowedDetails(rawDetails: unknown): Record<string, unknown> {
  if (!rawDetails || typeof rawDetails !== 'object' || Array.isArray(rawDetails)) {
    return {}
  }
  const sanitizedDetails: Record<string, unknown> = {}
  for (const key of ALLOWED_DETAIL_KEYS) {
    if (!safeHas(rawDetails, key)) {
      continue
    }
    const value = safeRead(rawDetails, key)
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      sanitizedDetails[key] = value
    }
  }
  return sanitizedDetails
}

function sanitizeError(err: unknown, seen = new Set<object>(), depth = 0): Record<string, unknown> {
  try {
    if (err === null || err === undefined) {
      return { errorType: 'UNKNOWN_ERROR' }
    }

    if (
      typeof err === 'string' ||
      typeof err === 'number' ||
      typeof err === 'boolean' ||
      typeof err === 'bigint' ||
      typeof err === 'symbol'
    ) {
      return {
        errorType: 'UNKNOWN_ERROR',
        message: truncate(String(err), MAX_MESSAGE_LENGTH),
      }
    }

    if (typeof err !== 'object') {
      return { errorType: 'UNKNOWN_ERROR' }
    }

    if (seen.has(err)) {
      return { errorType: 'CIRCULAR_ERROR_REFERENCE' }
    }

    seen.add(err)
    try {
      const rawName = safeRead(err, 'name')
      const rawMessage = safeRead(err, 'message')
      const rawStack = safeRead(err, 'stack')
      const rawCause = safeRead(err, 'cause')
      const rawErrorType = safeRead(err, 'errorType')

      if (safeIsApplicationError(err) || typeof rawErrorType === 'string') {
        const errorType = typeof rawErrorType === 'string' ? rawErrorType : 'UNKNOWN_ERROR'
        const name = typeof rawName === 'string' && rawName.length > 0 ? rawName : 'ApplicationError'
        const message = typeof rawMessage === 'string' ? truncate(rawMessage, MAX_MESSAGE_LENGTH) : errorType
        const sanitizedDetails = sanitizeAllowedDetails(safeRead(err, 'details'))
        const result: Record<string, unknown> = {
          name,
          errorType,
          message,
        }
        if (typeof rawStack === 'string' && rawStack.length > 0) {
          result.stack = truncate(rawStack, MAX_STACK_LENGTH)
        }
        if (Object.keys(sanitizedDetails).length > 0) {
          result.details = sanitizedDetails
        }
        if (rawCause !== undefined && depth < MAX_CAUSE_DEPTH) {
          result.cause = sanitizeError(rawCause, seen, depth + 1)
        }
        return result
      }

      const name = typeof rawName === 'string' && rawName.length > 0 ? rawName : 'Error'
      const rawOriginal = safeRead(err, 'original')
      const originalCode =
        rawOriginal && typeof rawOriginal === 'object' ? safeRead(rawOriginal, 'code') : undefined
      const code = toSafeCode(originalCode) ?? toSafeCode(safeRead(err, 'code'))

      const result: Record<string, unknown> = { name }
      if (typeof rawMessage === 'string') {
        result.message = truncate(rawMessage, MAX_MESSAGE_LENGTH)
      }
      if (code !== undefined) {
        result.code = code
      }
      if (typeof rawStack === 'string' && rawStack.length > 0) {
        result.stack = truncate(rawStack, MAX_STACK_LENGTH)
      }
      if (rawCause !== undefined && depth < MAX_CAUSE_DEPTH) {
        result.cause = sanitizeError(rawCause, seen, depth + 1)
      }
      return result
    } finally {
      seen.delete(err)
    }
  } catch {
    return { errorType: 'UNKNOWN_ERROR' }
  }
}

function sanitizeExtra(extra: unknown): Record<string, unknown> | undefined {
  try {
    if (extra === undefined || extra === null) {
      return undefined
    }

    if (safeIsError(extra)) {
      return { error: sanitizeError(extra) }
    }

    if (typeof extra !== 'object' || Array.isArray(extra)) {
      return undefined
    }

    const result: Record<string, unknown> = {}

    if (safeHas(extra, 'err')) {
      result.error = sanitizeError(safeRead(extra, 'err'))
    } else if (safeHas(extra, 'error')) {
      result.error = sanitizeError(safeRead(extra, 'error'))
    }

    for (const key of ALLOWED_EXTRA_KEYS) {
      if (!safeHas(extra, key)) {
        continue
      }
      const value = safeRead(extra, key)
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        result[key] = value
      } else if (Array.isArray(value)) {
        result[key] = value.filter((item) => typeof item === 'string' || typeof item === 'number')
      }
    }

    return Object.keys(result).length > 0 ? result : undefined
  } catch {
    return undefined
  }
}

function sanitizeContext(context: Record<string, unknown>): Record<string, unknown> {
  try {
    if (!context || typeof context !== 'object' || Array.isArray(context)) {
      return {}
    }
    const result: Record<string, unknown> = {}
    for (const key of ALLOWED_CONTEXT_KEYS) {
      if (!safeHas(context, key)) {
        continue
      }
      const value = safeRead(context, key)
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        result[key] = value
      }
    }
    return result
  } catch {
    return {}
  }
}

export function createLogger(writer: LogWriter['write']): Logger {
  let context: Record<string, unknown> = {}

  const write = (level: LogLevel, message: string, extra?: unknown): void => {
    const safeContext = sanitizeContext(context)
    let safeExtra = sanitizeExtra(extra)

    if (level === 'error') {
      if (safeExtra === undefined) {
        safeExtra = { error: { errorType: 'UNKNOWN_ERROR' } }
      } else if (safeExtra.error === undefined) {
        safeExtra.error = { errorType: 'UNKNOWN_ERROR' }
      }
    }

    const payload: Record<string, unknown> = {
      level,
      message,
      ...safeContext,
    }
    if (safeExtra !== undefined) {
      payload.extra = safeExtra
    }

    writer(level, JSON.stringify(payload))
  }

  return {
    addContext(next: Record<string, unknown>): void {
      context = { ...context, ...sanitizeContext(next) }
    },
    info(message: string, extra?: unknown): void {
      write('info', message, extra)
    },
    warn(message: string, extra?: unknown): void {
      write('warn', message, extra)
    },
    error(message: string, extra: ErrorLogExtra): void {
      write('error', message, extra)
    },
  }
}
