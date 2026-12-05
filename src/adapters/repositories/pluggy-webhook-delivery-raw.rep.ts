import type { Model, ModelStatic } from 'sequelize'
import type { AppContainer } from '../../infra/bootstrap/register.js'
import type { PluggyWebhookDeliveryRawRow } from '../../infra/db/models/pluggy-webhook-delivery-raw-model.js'

export interface RecordWebhookDeliveryArrivalInput {
  requestId: string
  receivedAt: Date
  sourceIp: string | undefined
  forwardedFor: string | undefined
  userAgent: string | undefined
  bodySize: number
  rawBody: string
  clientId: string | undefined
  eventId: string | undefined
  itemId: string | undefined
  event: string | undefined
}

export interface RecordWebhookDeliveryOutcomeInput {
  hmac: string
  reason: string
  httpStatus: number
  finishedAt: Date
}

// Auditoria pré-validação de `POST /webhooks/pluggy`: sem entity (não há invariante de negócio além do
// registro bruto da tentativa, mesmo precedente das demais tabelas `*_raw`) e SEMPRE autocommit —
// nunca lê `getTransaction()` do escopo (mesmo precedente de `PluggyCallRecorder`, D25), para que a
// linha sobreviva a qualquer recusa ou rollback de negócio.
export class PluggyWebhookDeliveryRawRep {
  private readonly model: ModelStatic<Model<PluggyWebhookDeliveryRawRow>>

  constructor(params: AppContainer) {
    this.model = params.db.models.pluggyWebhookDeliveryRaw
  }

  async recordArrival(input: RecordWebhookDeliveryArrivalInput): Promise<number> {
    // Campos extraídos antes da validação são truncados ao tamanho físico da coluna para que um JSON
    // malformado/anômalo nunca derrube o insert inicial por `ER_DATA_TOO_LONG`; `raw_body` preserva o
    // conteúdo integral (limitado a 16 KB na borda HTTP).
    const row = await this.model.create({
      request_id: truncateOrEmpty(input.requestId, 36),
      received_at: input.receivedAt,
      source_ip: truncateNullable(input.sourceIp, 45),
      forwarded_for: truncateNullable(input.forwardedFor, 255),
      user_agent: truncateNullable(input.userAgent, 255),
      body_size: input.bodySize,
      raw_body: input.rawBody,
      client_id: truncateNullable(input.clientId, 64),
      event_id: truncateNullable(input.eventId, 64),
      item_id: truncateNullable(input.itemId, 36),
      event: truncateNullable(input.event, 50),
      hmac: null,
      reason: null,
      http_status: null,
      finished_at: null,
    } as PluggyWebhookDeliveryRawRow)

    return row.get().id
  }

  async recordOutcome(id: number, outcome: RecordWebhookDeliveryOutcomeInput): Promise<void> {
    await this.model.update(
      {
        hmac: truncateOrEmpty(outcome.hmac, 20),
        reason: truncateOrEmpty(outcome.reason, 40),
        http_status: outcome.httpStatus,
        finished_at: outcome.finishedAt,
      } as Partial<PluggyWebhookDeliveryRawRow>,
      { where: { id } },
    )
  }
}

function truncateOrEmpty(value: string, maxLength: number): string {
  return value.slice(0, maxLength)
}

function truncateNullable(value: string | undefined, maxLength: number): string | null {
  if (value === undefined || value.length === 0) {
    return null
  }
  return value.slice(0, maxLength)
}
