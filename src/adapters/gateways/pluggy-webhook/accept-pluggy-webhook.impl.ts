import { createHmac, timingSafeEqual } from 'node:crypto'
import type { PluggyCredential } from '../../../entities/pluggy-credential.js'
import type { AppContainer } from '../../../infra/bootstrap/register.js'
import type {
  AcceptPluggyWebhookGateway,
  RecordDeliveryArrivalParams,
  WebhookDeliveryReason,
  WebhookHmacStatus,
  WebhookNotificationAuthResult,
  WebhookSignatureVerification,
} from '../../../interactors/pluggy-webhook/accept/accept-pluggy-webhook.types.js'
import type { PluggyCredentialRep } from '../../repositories/pluggy-credential.rep.js'
import type { PluggyWebhookDeliveryRawRep } from '../../repositories/pluggy-webhook-delivery-raw.rep.js'
import type { PluggyWebhookEventRep } from '../../repositories/pluggy-webhook-event.rep.js'
import DefaultInteractorGatewayImpl from '../default-gateway.impl.js'
import type { PluggyItemCredentialResolver } from '../pluggy-item-credential.resolver.js'

// Tolerância de 5 minutos recomendada pela Pluggy contra replay em `X-Pluggy-Signature`.
const SIGNATURE_TOLERANCE_SECONDS = 300
const DIGITS_ONLY_PATTERN = /^\d+$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i

// Gateway do caso de uso `accept-pluggy-webhook`. Concentra o mecanismo: auditoria pré-validação em
// autocommit, verificação criptográfica `X-Pluggy-Signature` sobre os bytes originais, resolução do
// vínculo item→credencial e comparação em tempo constante do segredo de conector.
export default class AcceptPluggyWebhookImpl
  extends DefaultInteractorGatewayImpl
  implements AcceptPluggyWebhookGateway
{
  private readonly pluggyWebhookDeliveryRawRep: PluggyWebhookDeliveryRawRep
  private readonly pluggyItemCredentialResolver: PluggyItemCredentialResolver
  private readonly pluggyCredentialRep: PluggyCredentialRep
  private readonly pluggyWebhookEventRep: PluggyWebhookEventRep
  private readonly webhookSigningSecrets: Readonly<Record<string, string>>
  private readonly requestId: string

  constructor(params: AppContainer) {
    super(params)
    this.pluggyWebhookDeliveryRawRep = params.pluggyWebhookDeliveryRawRep
    this.pluggyItemCredentialResolver = params.pluggyItemCredentialResolver
    this.pluggyCredentialRep = params.pluggyCredentialRep
    this.pluggyWebhookEventRep = params.pluggyWebhookEventRep
    this.webhookSigningSecrets = params.webhookSigningSecrets
    this.requestId = params.requestId
  }

  async recordDeliveryArrival(input: RecordDeliveryArrivalParams): Promise<number> {
    return this.pluggyWebhookDeliveryRawRep.recordArrival({
      requestId: this.requestId,
      receivedAt: new Date(),
      sourceIp: input.sourceIp,
      forwardedFor: input.forwardedFor,
      userAgent: input.userAgent,
      bodySize: input.rawBody.byteLength,
      rawBody: input.rawBody.toString('utf8'),
      clientId: input.clientId,
      eventId: input.eventId,
      itemId: input.itemId,
      event: input.event,
    })
  }

  // Falha no update final da auditoria registra erro no log mas nunca sobrescreve o desfecho já
  // decidido para a fila operacional.
  async recordDeliveryOutcome(
    deliveryId: number,
    outcome: { hmac: WebhookHmacStatus; reason: WebhookDeliveryReason; httpStatus: number },
  ): Promise<void> {
    try {
      await this.pluggyWebhookDeliveryRawRep.recordOutcome(deliveryId, {
        hmac: outcome.hmac,
        reason: outcome.reason,
        httpStatus: outcome.httpStatus,
        finishedAt: new Date(),
      })
    } catch (err) {
      this.logError('Falha ao atualizar desfecho em radar_pluggy_webhook_delivery_raw', { err, deliveryId })
    }
  }

  verifyApplicationSignature(
    clientId: string,
    rawBody: Buffer,
    signatureHeader: string,
  ): WebhookSignatureVerification {
    const signingSecret = this.signingSecretFor(clientId)
    if (signingSecret === undefined) {
      return { ok: true, hmac: 'NOT_REQUIRED' }
    }
    return verifyHmacHeader(signingSecret, rawBody, signatureHeader)
  }

  async authenticateItemNotification(input: {
    itemId: string
    clientId: string
    providedSecret: string
    rawBody: Buffer
    signatureHeader: string
    hmac: 'VALID' | 'NOT_REQUIRED'
  }): Promise<WebhookNotificationAuthResult> {
    const resolution = await this.pluggyItemCredentialResolver.resolveCredentialFor(input.itemId)
    if ('missing' in resolution) {
      const reason = resolution.missing === 'LINK' ? 'ITEM_NOT_LINKED' : 'CREDENTIAL_NOT_FOUND'
      return { ok: false, hmac: input.hmac, reason }
    }

    const { credential } = resolution
    if (input.clientId.length > 0 && credential.getClientId() !== input.clientId) {
      return { ok: false, hmac: input.hmac, reason: 'CLIENT_ID_MISMATCH' }
    }

    // Se o chamador omitiu `clientId` no corpo mas a Application dona do item já tem HMAC configurado,
    // exige e valida a assinatura contra o segredo dessa Application (impede bypass por omissão).
    let effectiveHmac: 'VALID' | 'NOT_REQUIRED' = input.hmac
    if (effectiveHmac !== 'VALID') {
      const credentialSigningSecret = this.signingSecretFor(credential.getClientId())
      if (credentialSigningSecret !== undefined) {
        const verification = verifyHmacHeader(credentialSigningSecret, input.rawBody, input.signatureHeader)
        if (!verification.ok) {
          return verification
        }
        effectiveHmac = verification.hmac
      }
    }

    return verifyCredentialConnectorSecret(credential, input.providedSecret, effectiveHmac)
  }

  async authenticateItemlessNotification(input: {
    clientId: string
    providedSecret: string
    hmac: 'VALID' | 'NOT_REQUIRED'
  }): Promise<WebhookNotificationAuthResult> {
    if (input.clientId.length === 0) {
      return { ok: false, hmac: input.hmac, reason: 'PAYLOAD_INCOMPLETE' }
    }

    const credential = await this.pluggyCredentialRep.findByClientId(input.clientId)
    if (!credential) {
      if (input.hmac === 'VALID') {
        return { ok: true, hmac: 'VALID' }
      }
      return { ok: false, hmac: input.hmac, reason: 'CREDENTIAL_NOT_FOUND' }
    }

    return verifyCredentialConnectorSecret(credential, input.providedSecret, input.hmac)
  }

  async enqueueEvent(input: { eventId: string; itemId: string; event: string }): Promise<{ alreadyKnown: boolean }> {
    const { alreadyKnown } = await this.pluggyWebhookEventRep.enqueue(input)
    return { alreadyKnown }
  }

  private signingSecretFor(clientId: string): string | undefined {
    if (clientId.length === 0 || !Object.hasOwn(this.webhookSigningSecrets, clientId)) {
      return undefined
    }
    return this.webhookSigningSecrets[clientId]
  }
}

function verifyCredentialConnectorSecret(
  credential: PluggyCredential,
  providedSecret: string,
  hmac: 'VALID' | 'NOT_REQUIRED',
): WebhookNotificationAuthResult {
  const webhook = credential.getWebhook()
  if (!webhook) {
    return { ok: false, hmac, reason: 'WEBHOOK_NOT_PROVISIONED' }
  }
  if (providedSecret.length === 0) {
    return { ok: false, hmac, reason: 'CONNECTOR_SECRET_MISSING' }
  }
  if (!secretsMatch(webhook.secret, providedSecret)) {
    return { ok: false, hmac, reason: 'CONNECTOR_SECRET_MISMATCH' }
  }
  return { ok: true, hmac }
}

function verifyHmacHeader(
  signingSecret: string,
  rawBody: Buffer,
  signatureHeader: string,
): WebhookSignatureVerification {
  if (signatureHeader.trim().length === 0) {
    return { ok: false, hmac: 'MISSING', reason: 'SIGNATURE_MISSING' }
  }

  const parsed = parseSignatureHeader(signatureHeader)
  if (!parsed) {
    return { ok: false, hmac: 'INVALID', reason: 'SIGNATURE_INVALID' }
  }

  // Valida a assinatura criptográfica ANTES da janela de tempo: lixo forjado com `t=1` cai em
  // `SIGNATURE_INVALID`; só assinatura autêntica atrasada (> 5 min) cai em `SIGNATURE_EXPIRED`.
  const expectedHex = createHmac('sha256', signingSecret)
    .update(`${parsed.timestampRaw}.`, 'utf8')
    .update(rawBody)
    .digest('hex')

  if (!secretsMatch(expectedHex, parsed.signatureHex.toLowerCase())) {
    return { ok: false, hmac: 'INVALID', reason: 'SIGNATURE_INVALID' }
  }

  const nowSeconds = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - parsed.timestampSeconds) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, hmac: 'EXPIRED', reason: 'SIGNATURE_EXPIRED' }
  }

  return { ok: true, hmac: 'VALID' }
}

function parseSignatureHeader(
  header: string,
): { timestampRaw: string; timestampSeconds: number; signatureHex: string } | undefined {
  let timestampRaw: string | undefined
  let signatureHex: string | undefined

  for (const part of header.split(',')) {
    const eqIndex = part.indexOf('=')
    if (eqIndex <= 0) continue
    const key = part.slice(0, eqIndex).trim()
    const value = part.slice(eqIndex + 1).trim()
    if (key === 't') {
      timestampRaw = value
    } else if (key === 'v1') {
      signatureHex = value
    }
  }

  if (!timestampRaw || !DIGITS_ONLY_PATTERN.test(timestampRaw) || !signatureHex || !SHA256_HEX_PATTERN.test(signatureHex)) {
    return undefined
  }

  const timestampSeconds = Number(timestampRaw)
  if (!Number.isSafeInteger(timestampSeconds)) {
    return undefined
  }

  return { timestampRaw, timestampSeconds, signatureHex }
}

function secretsMatch(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected, 'utf8')
  const providedBuffer = Buffer.from(provided, 'utf8')

  if (expectedBuffer.length !== providedBuffer.length) {
    return false
  }

  return timingSafeEqual(expectedBuffer, providedBuffer)
}
