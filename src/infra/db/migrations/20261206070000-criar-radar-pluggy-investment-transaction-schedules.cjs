// Tabela de controle por ativo (`item_id`, `investment_id`) para agendamento periódico de busca
// de transações de investimento (spec 2026-12-06-0648-agendamento-transacoes-investimento).
// 1 linha fixa por ativo, sem `lease_until` (trava unificada em `next_run_at`) e com `next_page`
// para retomada de paginações longas.
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('radar_pluggy_investment_transaction_schedules', {
      id: { type: Sequelize.BIGINT.UNSIGNED, allowNull: false, autoIncrement: true, primaryKey: true },
      item_id: { type: Sequelize.STRING(36), allowNull: false },
      investment_id: { type: Sequelize.STRING(36), allowNull: false },
      state: {
        type: Sequelize.STRING(20),
        allowNull: false,
        comment:
          'Valores (INVESTMENT_TRANSACTION_SCHEDULE_STATES, entities/pluggy-investment-transaction-schedule): ' +
          'PENDING = aguardando execução ou reconfirmação desde a página 1; ' +
          'RUNNING = em execução (trava temporária via next_run_at); ' +
          'DONE = varredura completa sincronizada; ' +
          'FAILED = última tentativa falhou; ' +
          'INACTIVE = item inativo ou removido (não elegível).',
      },
      next_page: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false },
      next_run_at: { type: Sequelize.DATE(3), allowNull: false },
      last_synced_at: { type: Sequelize.DATE(3), allowNull: true },
      source_updated_at: { type: Sequelize.DATE(3), allowNull: true },
      attempts: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false },
      last_error: { type: Sequelize.STRING(500), allowNull: true },
      created_at: { type: Sequelize.DATE(3), allowNull: false },
      updated_at: { type: Sequelize.DATE(3), allowNull: false },
    })

    await queryInterface.addIndex('radar_pluggy_investment_transaction_schedules', ['item_id', 'investment_id'], {
      unique: true,
      name: 'uq_radar_pluggy_inv_tx_schedules_item_investment',
    })
    await queryInterface.addIndex(
      'radar_pluggy_investment_transaction_schedules',
      ['state', 'last_synced_at', 'next_run_at', 'id'],
      {
        name: 'idx_radar_pluggy_inv_tx_schedules_priority_new',
      },
    )
    await queryInterface.addIndex('radar_pluggy_investment_transaction_schedules', ['next_run_at', 'id', 'state'], {
      name: 'idx_radar_pluggy_inv_tx_schedules_due',
    })
  },

  async down(queryInterface) {
    await queryInterface.removeIndex(
      'radar_pluggy_investment_transaction_schedules',
      'idx_radar_pluggy_inv_tx_schedules_due',
    )
    await queryInterface.removeIndex(
      'radar_pluggy_investment_transaction_schedules',
      'idx_radar_pluggy_inv_tx_schedules_priority_new',
    )
    await queryInterface.removeIndex(
      'radar_pluggy_investment_transaction_schedules',
      'uq_radar_pluggy_inv_tx_schedules_item_investment',
    )
    await queryInterface.dropTable('radar_pluggy_investment_transaction_schedules')
  },
}
