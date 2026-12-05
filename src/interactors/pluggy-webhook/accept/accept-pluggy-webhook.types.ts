import type { ApplicationError } from '../../../shared/application-error.js'
import type { DefaultGateway } from '../../default/default-gateway.js'

// Recebimento de uma notificação da Pluggy. O caso de uso grava a tentativa bruta antes da validação,
// verifica autenticidade (HMAC da Application quando configurado + vínculo e segredo da credencial),
// distingue o motivo da decisão nos logs e na auditoria, e só enfileira eventos válidos de item.
//
// O payload é gatilho, não dado (fronteira-pluggy, regra 8): para a fila só saem identificadores.

export const WEBHOOK_HMAC_STATUSES = [
  'VALID',
  'NOT_REQUIRED',
  'NOT_CHECKED',
  'MISSING',
  'EXPIRED',
  'INVALID',
] as const
export type WebhookHmacStatus = (typeof WEBHOOK_HMAC_STATUSES)[number]

export const WEBHOOK_DELIVERY_REASONS = [
  'ACCEPTED',
  'ALREADY_KNOWN',
  'EVENT_IGNORED',
  'PAYLOAD_MALFORMED',
  'PAYLOAD_INCOMPLETE',
  'SIGNATURE_MISSING',
  'SIGNATURE_EXPIRED',
  'SIGNATURE_INVALID',
  'ITEM_NOT_LINKED',
  'CREDENTIAL_NOT_FOUND',
  'CLIENT_ID_MISMATCH',
  'WEBHOOK_NOT_PROVISIONED',
  'CONNECTOR_SECRET_MISSING',
  'CONNECTOR_SECRET_MISMATCH',
  'INTERNAL_FAILURE',
] as const
export type WebhookDeliveryReason = (typeof WEBHOOK_DELIVERY_REASONS)[number]

export type WebhookSignatureVerification =
  | { ok: true; hmac: 'VALID' | 'NOT_REQUIRED' }
  | {
      ok: false
      hmac: 'MISSING' | 'EXPIRED' | 'INVALID'
      reason: 'SIGNATURE_MISSING' | 'SIGNATURE_EXPIRED' | 'SIGNATURE_INVALID'
    }

export type WebhookNotificationAuthResult =
  | { ok: true; hmac: 'VALID' | 'NOT_REQUIRED' }
  | { ok: false; hmac: WebhookHmacStatus; reason: WebhookDeliveryReason }

export type RecordDeliveryArrivalParams = {
  rawBody: Buffer
  sourceIp: string | undefined
  forwardedFor: string | undefined
  userAgent: string | undefined
  clientId: string | undefined
  eventId: string | undefined
  itemId: string | undefined
  event: string | undefined
}

export interface AcceptPluggyWebhookGateway extends DefaultGateway {
  recordDeliveryArrival(input: RecordDeliveryArrivalParams): Promise<number>
  recordDeliveryOutcome(
    deliveryId: number,
    outcome: { hmac: WebhookHmacStatus; reason: WebhookDeliveryReason; httpStatus: number },
  ): Promise<void>
  verifyApplicationSignature(
    clientId: string,
    rawBody: Buffer,
    signatureHeader: string,
  ): WebhookSignatureVerification
  authenticateItemNotification(input: {
    itemId: string
    clientId: string
    providedSecret: string
    rawBody: Buffer
    signatureHeader: string
    hmac: 'VALID' | 'NOT_REQUIRED'
  }): Promise<WebhookNotificationAuthResult>
  authenticateItemlessNotification(input: {
    clientId: string
    providedSecret: string
    hmac: 'VALID' | 'NOT_REQUIRED'
  }): Promise<WebhookNotificationAuthResult>
  enqueueEvent(input: { eventId: string; itemId: string; event: string }): Promise<{ alreadyKnown: boolean }>
}

export type AcceptPluggyWebhookInput = {
  rawBody: Buffer
  signatureHeader: string
  providedSecret: string
  sourceIp: string | undefined
  forwardedFor: string | undefined
  userAgent: string | undefined
}

export type AcceptPluggyWebhookResult =
  | { outcome: 'ENQUEUED'; alreadyKnown: boolean }
  | { outcome: 'IGNORED' }

export type AcceptPluggyWebhookOutput = {
  data?: AcceptPluggyWebhookResult
  error?: ApplicationError
}
