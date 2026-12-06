// A Pluggy pode emitir o mesmo consent_id para itens distintos (ex.: múltiplas instituições ou
// conexões sob o mesmo consentimento Open Finance). A chave única do estado vigente é item_id;
// consent_id permanece indexado para consulta, mas sem restrição UNIQUE.
//
// Cada direção usa um único ALTER TABLE atômico (MySQL 8.4/InnoDB): se o down encontrar
// consent_id duplicado, toda a instrução falha atomicamente sem remover o índice de leitura nem
// alterar dados existentes.
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      'ALTER TABLE `radar_pluggy_consents` DROP INDEX `uq_radar_pluggy_consents_consent_id`, ADD INDEX `idx_radar_pluggy_consents_consent_id` (`consent_id`)',
    )
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      'ALTER TABLE `radar_pluggy_consents` DROP INDEX `idx_radar_pluggy_consents_consent_id`, ADD UNIQUE INDEX `uq_radar_pluggy_consents_consent_id` (`consent_id`)',
    )
  },
}
