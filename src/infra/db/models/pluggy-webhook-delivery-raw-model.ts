import { DataTypes, Model, type Sequelize } from 'sequelize'

// Espelha, coluna a coluna, migrations/20261205100000-criar-radar-pluggy-webhook-delivery-raw.cjs —
// ver teste de contrato em tests/infra/db/models/pluggy-webhook-delivery-raw-model.contract.test.ts.
//
// Exceção documentada às demais tabelas `*_raw`: a linha nasce na chegada (antes de validar) e recebe
// uma única atualização ao fim do processamento com o desfecho (`hmac`, `reason`, `http_status`,
// `finished_at`). Sem chave única em `event_id` — reentregas gravam linhas distintas.
export interface PluggyWebhookDeliveryRawRow {
  id: number
  request_id: string
  received_at: Date
  source_ip: string | null
  forwarded_for: string | null
  user_agent: string | null
  body_size: number
  raw_body: string
  client_id: string | null
  event_id: string | null
  item_id: string | null
  event: string | null
  hmac: string | null
  reason: string | null
  http_status: number | null
  finished_at: Date | null
}

export function definePluggyWebhookDeliveryRawModel(sequelize: Sequelize) {
  return sequelize.define<Model<PluggyWebhookDeliveryRawRow>>(
    'PluggyWebhookDeliveryRaw',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, autoIncrement: true, primaryKey: true },
      request_id: { type: DataTypes.STRING(36), allowNull: false },
      received_at: { type: DataTypes.DATE(3), allowNull: false },
      source_ip: { type: DataTypes.STRING(45), allowNull: true },
      forwarded_for: { type: DataTypes.STRING(255), allowNull: true },
      user_agent: { type: DataTypes.STRING(255), allowNull: true },
      body_size: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
      raw_body: { type: DataTypes.TEXT, allowNull: false },
      client_id: { type: DataTypes.STRING(64), allowNull: true },
      event_id: { type: DataTypes.STRING(64), allowNull: true },
      item_id: { type: DataTypes.STRING(36), allowNull: true },
      event: { type: DataTypes.STRING(50), allowNull: true },
      hmac: { type: DataTypes.STRING(20), allowNull: true },
      reason: { type: DataTypes.STRING(40), allowNull: true },
      http_status: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true },
      finished_at: { type: DataTypes.DATE(3), allowNull: true },
    },
    {
      tableName: 'radar_pluggy_webhook_delivery_raw',
      timestamps: false,
    },
  )
}
