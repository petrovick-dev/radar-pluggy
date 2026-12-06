import { DataTypes, Model, type Sequelize } from 'sequelize'

// Espelha `radar_pluggy_investment_transaction_schedules` (spec 2026-12-06-0648-agendamento-transacoes-investimento).
export interface PluggyInvestmentTransactionScheduleRow {
  id: number
  item_id: string
  investment_id: string
  state: string
  next_page: number
  next_run_at: Date
  last_synced_at: Date | null
  source_updated_at: Date | null
  attempts: number
  last_error: string | null
  created_at: Date
  updated_at: Date
}

export function definePluggyInvestmentTransactionScheduleModel(sequelize: Sequelize) {
  return sequelize.define<Model<PluggyInvestmentTransactionScheduleRow>>(
    'PluggyInvestmentTransactionSchedule',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, autoIncrement: true, primaryKey: true },
      item_id: { type: DataTypes.STRING(36), allowNull: false },
      investment_id: { type: DataTypes.STRING(36), allowNull: false },
      state: { type: DataTypes.STRING(20), allowNull: false },
      next_page: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
      next_run_at: { type: DataTypes.DATE(3), allowNull: false },
      last_synced_at: { type: DataTypes.DATE(3), allowNull: true },
      source_updated_at: { type: DataTypes.DATE(3), allowNull: true },
      attempts: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
      last_error: { type: DataTypes.STRING(500), allowNull: true },
      created_at: { type: DataTypes.DATE(3), allowNull: false },
      updated_at: { type: DataTypes.DATE(3), allowNull: false },
    },
    {
      tableName: 'radar_pluggy_investment_transaction_schedules',
      timestamps: false,
    },
  )
}
