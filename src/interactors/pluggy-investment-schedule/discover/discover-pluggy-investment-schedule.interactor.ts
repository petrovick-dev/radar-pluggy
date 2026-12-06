import type { AppContainer } from '../../../infra/bootstrap/register.js'
import { ApplicationError } from '../../../shared/application-error.js'
import type {
  DiscoverPluggyInvestmentScheduleGateway,
  DiscoverPluggyInvestmentScheduleInput,
  DiscoverPluggyInvestmentScheduleOutput,
} from './discover-pluggy-investment-schedule.types.js'

// Descoberta agendada de ativos por item (`GET /investments?itemId=...`).
// Persiste posições atuais (`radar_pluggy_positions`), snapshots (`radar_pluggy_position_snapshots`),
// raw quando novo ou alterado (`radar_pluggy_position_raw`) e alimenta a fila de transações
// (`radar_pluggy_investment_transaction_schedules`) na mesma transação.
export class DiscoverPluggyInvestmentScheduleInteractor {
  private readonly gateway: DiscoverPluggyInvestmentScheduleGateway

  constructor(params: AppContainer) {
    this.gateway = params.discoverPluggyInvestmentScheduleImpl
  }

  async execute(input: DiscoverPluggyInvestmentScheduleInput): Promise<DiscoverPluggyInvestmentScheduleOutput> {
    const { itemId, initialScheduleDelayMs, leaseGuard, shouldStop } = input
    this.gateway.addContext({ messageType: 'DISCOVER_PLUGGY_INVESTMENT_SCHEDULE', itemId })

    const shouldAbort = () => Boolean(leaseGuard?.isLost() || shouldStop?.())

    try {
      this.assertCanProceed(itemId, leaseGuard?.isLost() ?? false, shouldStop?.() ?? false)

      const investments = await this.gateway.readInvestmentsForItem(itemId, shouldAbort)

      this.assertCanProceed(itemId, leaseGuard?.isLost() ?? false, shouldStop?.() ?? false)

      const persisted = await this.gateway.registerDiscoveredInvestments(
        itemId,
        investments,
        initialScheduleDelayMs,
      )

      if (!persisted.itemActive) {
        this.gateway.logInfo('Vínculo do item inativo ou removido durante a descoberta, agendas não gravadas')
        return { data: { discovered: investments.length, created: 0, skippedInactive: true } }
      }

      this.gateway.logInfo('Descoberta de ativos concluída', {
        discovered: investments.length,
        created: persisted.created,
      })

      return {
        data: {
          discovered: investments.length,
          created: persisted.created,
          skippedInactive: false,
        },
      }
    } catch (err) {
      if (shouldStop?.()) {
        this.gateway.logInfo('Descoberta de ativos interrompida por shutdown', { itemId })
        return { error: new ApplicationError('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_STOPPED', { itemId }) }
      }
      if (err instanceof ApplicationError && err.errorType === 'PLUGGY_ITEM_INGESTION_LEASE_LOST') {
        this.gateway.logInfo('Lease perdido durante descoberta de ativos', { itemId })
        return { error: err }
      }
      if (err instanceof ApplicationError && err.errorType === 'PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_STOPPED') {
        this.gateway.logInfo('Descoberta de ativos interrompida por shutdown', { itemId })
        return { error: err }
      }

      this.gateway.logError('Falha ao descobrir ativos do item', { err })
      if (err instanceof ApplicationError) {
        return { error: err }
      }
      return { error: new ApplicationError('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_FAILED', { itemId }) }
    }
  }

  private assertCanProceed(itemId: string, leaseLost: boolean, stopping: boolean): void {
    if (leaseLost) {
      throw new ApplicationError('PLUGGY_ITEM_INGESTION_LEASE_LOST', { itemId })
    }
    if (stopping) {
      throw new ApplicationError('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_STOPPED', { itemId })
    }
  }
}
