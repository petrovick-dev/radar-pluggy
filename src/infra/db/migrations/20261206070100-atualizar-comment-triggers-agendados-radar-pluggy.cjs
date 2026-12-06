// Atualiza o COMMENT das colunas `trigger` que compartilham o vocabulário `PLUGGY_CALL_TRIGGERS`
// após a inclusão de `SCHEDULED_INVESTMENTS_SYNC` e `SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC`
// (modelagem-de-dados: nunca editar migration já aplicada, sempre criar migration nova).
const COLUNAS = [
  {
    table: 'radar_pluggy_calls',
    column: 'trigger',
    upComment:
      'Valores (PLUGGY_CALL_TRIGGERS, entities/pluggy-call): origem da chamada - ' +
      'CREDENTIAL_REGISTRATION_VALIDATION, CREDENTIAL_REGISTRATION_PROVISIONING, ' +
      'CREDENTIAL_REGISTRATION_PRELOAD (cadastro de credencial); WEBHOOK, WEBHOOK_RECONCILIATION; ' +
      'BOOT_RECOVERY (retomada no boot); MANUAL_HISTORY_LOAD; USER_REFRESH; REAL_TIME_BALANCE; ' +
      'SYSTEM_INTERNAL; SCHEDULED_INVESTMENTS_SYNC; SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC.',
    downComment:
      'Valores (PLUGGY_CALL_TRIGGERS, entities/pluggy-call): origem da chamada - ' +
      'CREDENTIAL_REGISTRATION_VALIDATION, CREDENTIAL_REGISTRATION_PROVISIONING, ' +
      'CREDENTIAL_REGISTRATION_PRELOAD (cadastro de credencial); WEBHOOK, WEBHOOK_RECONCILIATION; ' +
      'BOOT_RECOVERY (retomada no boot); MANUAL_HISTORY_LOAD; USER_REFRESH; REAL_TIME_BALANCE; SYSTEM_INTERNAL.',
  },
  {
    table: 'radar_pluggy_item_ingestion_leases',
    column: 'trigger',
    upComment:
      'Valores (PLUGGY_CALL_TRIGGERS, entities/pluggy-call, vocabulário compartilhado): quem detém o ' +
      'lease - CREDENTIAL_REGISTRATION_VALIDATION, CREDENTIAL_REGISTRATION_PROVISIONING, ' +
      'CREDENTIAL_REGISTRATION_PRELOAD, WEBHOOK, WEBHOOK_RECONCILIATION, BOOT_RECOVERY, ' +
      'MANUAL_HISTORY_LOAD, USER_REFRESH, REAL_TIME_BALANCE, SYSTEM_INTERNAL, ' +
      'SCHEDULED_INVESTMENTS_SYNC, SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC.',
    downComment:
      'Valores (PLUGGY_CALL_TRIGGERS, entities/pluggy-call, vocabulário compartilhado): quem detém o ' +
      'lease - CREDENTIAL_REGISTRATION_VALIDATION, CREDENTIAL_REGISTRATION_PROVISIONING, ' +
      'CREDENTIAL_REGISTRATION_PRELOAD, WEBHOOK, WEBHOOK_RECONCILIATION, BOOT_RECOVERY, ' +
      'MANUAL_HISTORY_LOAD, USER_REFRESH, REAL_TIME_BALANCE, SYSTEM_INTERNAL.',
  },
]

module.exports = {
  async up(queryInterface, Sequelize) {
    for (const c of COLUNAS) {
      await queryInterface.changeColumn(c.table, c.column, {
        type: Sequelize.STRING(50),
        allowNull: false,
        comment: c.upComment,
      })
    }
  },

  async down(queryInterface, Sequelize) {
    for (const c of COLUNAS) {
      await queryInterface.changeColumn(c.table, c.column, {
        type: Sequelize.STRING(50),
        allowNull: false,
        comment: c.downComment,
      })
    }
  },
}
