// Auditoria pré-validação de toda tentativa recebida em `POST /webhooks/pluggy`, antes de validar
// JSON, assinatura HMAC ou vínculo de item (spec 2026-12-05-0824-seguranca-webhook-pluggy).
//
// Diferente de `radar_pluggy_webhook_events` (fila operacional com unicidade em `event_id`), esta
// tabela grava uma linha por tentativa que chega — inclusive recusas e reentregas do mesmo evento —
// e recebe uma única atualização ao fim do processamento com `hmac`, `reason`, `http_status` e
// `finished_at`. Nunca armazena cabeçalhos de autenticação ou segredos; `raw_body` é limitado a
// 16 KB na borda HTTP.
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('radar_pluggy_webhook_delivery_raw', {
      id: { type: Sequelize.BIGINT.UNSIGNED, allowNull: false, autoIncrement: true, primaryKey: true },
      request_id: { type: Sequelize.STRING(36), allowNull: false },
      received_at: { type: Sequelize.DATE(3), allowNull: false },
      source_ip: { type: Sequelize.STRING(45), allowNull: true },
      forwarded_for: { type: Sequelize.STRING(255), allowNull: true },
      user_agent: { type: Sequelize.STRING(255), allowNull: true },
      body_size: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false },
      raw_body: { type: Sequelize.TEXT, allowNull: false },
      client_id: { type: Sequelize.STRING(64), allowNull: true },
      event_id: { type: Sequelize.STRING(64), allowNull: true },
      item_id: { type: Sequelize.STRING(36), allowNull: true },
      event: { type: Sequelize.STRING(50), allowNull: true },
      hmac: {
        type: Sequelize.STRING(20),
        allowNull: true,
        comment:
          'Valores (WEBHOOK_HMAC_STATUSES): VALID = assinatura válida; NOT_REQUIRED = Application sem HMAC configurado; NOT_CHECKED = não avaliado; MISSING = cabeçalho ausente; EXPIRED = timestamp > 5 min; INVALID = HMAC inválido.',
      },
      reason: {
        type: Sequelize.STRING(40),
        allowNull: true,
        comment:
          'Valores (WEBHOOK_DELIVERY_REASONS): ACCEPTED = enfileirado; ALREADY_KNOWN = reentrega; EVENT_IGNORED = evento sem item ignorado; PAYLOAD_MALFORMED = JSON inválido; PAYLOAD_INCOMPLETE = campo ausente; SIGNATURE_MISSING = sem assinatura; SIGNATURE_EXPIRED = assinatura expirada; SIGNATURE_INVALID = assinatura inválida; ITEM_NOT_LINKED = item sem vínculo; CREDENTIAL_NOT_FOUND = credencial ausente; CLIENT_ID_MISMATCH = clientId divergente; WEBHOOK_NOT_PROVISIONED = webhook não provisionado; CONNECTOR_SECRET_MISSING = segredo ausente; CONNECTOR_SECRET_MISMATCH = segredo divergente; INTERNAL_FAILURE = erro interno.',
      },
      http_status: { type: Sequelize.SMALLINT.UNSIGNED, allowNull: true },
      finished_at: { type: Sequelize.DATE(3), allowNull: true },
    })

    await queryInterface.addIndex('radar_pluggy_webhook_delivery_raw', ['event_id'], {
      name: 'idx_radar_pluggy_webhook_delivery_raw_event_id',
    })
    await queryInterface.addIndex('radar_pluggy_webhook_delivery_raw', ['received_at'], {
      name: 'idx_radar_pluggy_webhook_delivery_raw_received_at',
    })
    await queryInterface.addIndex('radar_pluggy_webhook_delivery_raw', ['request_id'], {
      name: 'idx_radar_pluggy_webhook_delivery_raw_request_id',
    })
  },

  async down(queryInterface) {
    await queryInterface.removeIndex(
      'radar_pluggy_webhook_delivery_raw',
      'idx_radar_pluggy_webhook_delivery_raw_request_id',
    )
    await queryInterface.removeIndex(
      'radar_pluggy_webhook_delivery_raw',
      'idx_radar_pluggy_webhook_delivery_raw_received_at',
    )
    await queryInterface.removeIndex(
      'radar_pluggy_webhook_delivery_raw',
      'idx_radar_pluggy_webhook_delivery_raw_event_id',
    )
    await queryInterface.dropTable('radar_pluggy_webhook_delivery_raw')
  },
}
