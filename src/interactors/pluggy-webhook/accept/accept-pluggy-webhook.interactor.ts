import { PluggyWebhookEvent } from '../../../entities/pluggy-webhook-event.js'
import type { AppContainer } from '../../../infra/bootstrap/register.js'
import { ApplicationError } from '../../../shared/application-error.js'
import type {
  AcceptPluggyWebhookGateway,
  AcceptPluggyWebhookInput,
  AcceptPluggyWebhookOutput,
  WebhookDeliveryReason,
  WebhookHmacStatus,
} from './accept-pluggy-webhook.types.js'

interface ParsedWebhookFields {
  eventId: string
  itemId: string
  event: string
  clientId: string
  triggeredBy: string
}

// Aceita (ou recusa) uma tentativa em `POST /webhooks/pluggy`: audita a chegada antes de validar,
// verifica HMAC da Application sobre os bytes brutos quando configurado, valida o vínculo e o segredo
// de conector da credencial, e enfileira o evento. A Pluggy exige 2xx em até 10 segundos e reentrega
// respostas retentáveis (5xx/429/408) em até 3 tentativas (imediata, ~15 min e ~2 h).
export class AcceptPluggyWebhookInteractor {
  private readonly gateway: AcceptPluggyWebhookGateway

  constructor(params: AppContainer) {
    this.gateway = params.acceptPluggyWebhookImpl
  }

  async execute(input: AcceptPluggyWebhookInput): Promise<AcceptPluggyWebhookOutput> {
    const parsed = parseJsonObject(input.rawBody)
    this.attachLogContext(input, parsed)

    let deliveryId: number | undefined
    let currentHmac: WebhookHmacStatus = 'NOT_CHECKED'

    try {
      deliveryId = await this.gateway.recordDeliveryArrival({
        rawBody: input.rawBody,
        sourceIp: input.sourceIp,
        forwardedFor: input.forwardedFor,
        userAgent: input.userAgent,
        clientId: parsed?.clientId,
        eventId: parsed?.eventId,
        itemId: parsed?.itemId,
        event: parsed?.event,
      })

      if (!parsed) {
        return await this.refuse(deliveryId, 'PAYLOAD_MALFORMED', 'NOT_CHECKED')
      }

      const signature = this.gateway.verifyApplicationSignature(
        parsed.clientId,
        input.rawBody,
        input.signatureHeader,
      )
      if (!signature.ok) {
        return await this.refuse(deliveryId, signature.reason, signature.hmac)
      }
      currentHmac = signature.hmac

      if (parsed.event.length === 0 || parsed.eventId.length === 0) {
        return await this.refuse(deliveryId, 'PAYLOAD_INCOMPLETE', currentHmac)
      }

      if (parsed.itemId.length === 0) {
        return await this.handleItemlessEvent(deliveryId, parsed, input.providedSecret, signature.hmac)
      }

      const auth = await this.gateway.authenticateItemNotification({
        itemId: parsed.itemId,
        clientId: parsed.clientId,
        providedSecret: input.providedSecret,
        rawBody: input.rawBody,
        signatureHeader: input.signatureHeader,
        hmac: signature.hmac,
      })
      if (!auth.ok) {
        return await this.refuse(deliveryId, auth.reason, auth.hmac)
      }
      currentHmac = auth.hmac

      const { alreadyKnown } = await this.gateway.enqueueEvent({
        eventId: parsed.eventId,
        itemId: parsed.itemId,
        event: parsed.event,
      })
      const reason: WebhookDeliveryReason = alreadyKnown ? 'ALREADY_KNOWN' : 'ACCEPTED'
      await this.gateway.recordDeliveryOutcome(deliveryId, { hmac: currentHmac, reason, httpStatus: 202 })
      this.gateway.logInfo('Notificação aceita', {
        reason,
        hmac: currentHmac,
        httpStatus: 202,
        alreadyKnown,
        deliveryId,
      })

      return { data: { outcome: 'ENQUEUED', alreadyKnown } }
    } catch (err) {
      if (deliveryId !== undefined) {
        await this.gateway.recordDeliveryOutcome(deliveryId, {
          hmac: currentHmac,
          reason: 'INTERNAL_FAILURE',
          httpStatus: 503,
        })
      }
      this.gateway.logError('Erro inesperado ao aceitar notificação', {
        err,
        reason: 'INTERNAL_FAILURE',
        hmac: currentHmac,
        httpStatus: 503,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
      })
      if (err instanceof ApplicationError) {
        return { error: err }
      }
      return {
        error: new ApplicationError(
          'PLUGGY_WEBHOOK_ACCEPT_FAILED',
          parsed?.itemId ? { itemId: parsed.itemId } : undefined,
        ),
      }
    }
  }

  private async handleItemlessEvent(
    deliveryId: number,
    parsed: ParsedWebhookFields,
    providedSecret: string,
    hmac: 'VALID' | 'NOT_REQUIRED',
  ): Promise<AcceptPluggyWebhookOutput> {
    if (!PluggyWebhookEvent.isItemlessIgnoredEvent(parsed.event)) {
      return this.refuse(deliveryId, 'PAYLOAD_INCOMPLETE', hmac)
    }

    const auth = await this.gateway.authenticateItemlessNotification({
      clientId: parsed.clientId,
      providedSecret,
      hmac,
    })
    if (!auth.ok) {
      return this.refuse(deliveryId, auth.reason, auth.hmac)
    }

    await this.gateway.recordDeliveryOutcome(deliveryId, {
      hmac: auth.hmac,
      reason: 'EVENT_IGNORED',
      httpStatus: 204,
    })
    this.gateway.logInfo('Notificação ignorada (evento sem item)', {
      reason: 'EVENT_IGNORED',
      hmac: auth.hmac,
      httpStatus: 204,
      deliveryId,
    })

    return { data: { outcome: 'IGNORED' } }
  }

  private async refuse(
    deliveryId: number,
    reason: WebhookDeliveryReason,
    hmac: WebhookHmacStatus,
  ): Promise<AcceptPluggyWebhookOutput> {
    await this.gateway.recordDeliveryOutcome(deliveryId, { hmac, reason, httpStatus: 503 })
    this.gateway.logError('Notificação recusada', { reason, hmac, httpStatus: 503, deliveryId })
    return { error: new ApplicationError('PLUGGY_WEBHOOK_NOT_ACCEPTED', { reason }) }
  }

  private attachLogContext(input: AcceptPluggyWebhookInput, parsed: ParsedWebhookFields | undefined): void {
    this.gateway.addContext({
      messageType: 'ACCEPT_PLUGGY_WEBHOOK',
      ...(parsed?.eventId ? { eventId: parsed.eventId } : {}),
      ...(parsed?.itemId ? { itemId: parsed.itemId } : {}),
      ...(parsed?.event ? { event: parsed.event } : {}),
      ...(parsed?.clientId ? { clientId: parsed.clientId } : {}),
      ...(parsed?.triggeredBy ? { triggeredBy: parsed.triggeredBy } : {}),
      ...(input.sourceIp ? { sourceIp: input.sourceIp } : {}),
      ...(input.forwardedFor ? { forwardedFor: input.forwardedFor } : {}),
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    })
  }
}

function parseJsonObject(rawBody: Buffer): ParsedWebhookFields | undefined {
  if (rawBody.byteLength === 0) {
    return undefined
  }
  try {
    const decoded: unknown = JSON.parse(rawBody.toString('utf8'))
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
      return undefined
    }
    const record = decoded as Record<string, unknown>
    return {
      eventId: readTrimmedString(record.eventId),
      itemId: readTrimmedString(record.itemId),
      event: readTrimmedString(record.event),
      clientId: readTrimmedString(record.clientId),
      triggeredBy: readTrimmedString(record.triggeredBy),
    }
  } catch {
    return undefined
  }
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
