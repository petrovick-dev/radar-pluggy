import type { AppContainer } from '../../../infra/bootstrap/register.js'
import type {
  DiscoveredInvestment,
  DiscoverPluggyInvestmentScheduleGateway,
} from '../../../interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.types.js'
import { ApplicationError } from '../../../shared/application-error.js'
import type { PluggyCredentialItemRep } from '../../repositories/pluggy-credential-item.rep.js'
import type { PluggyInvestmentTransactionScheduleRep } from '../../repositories/pluggy-investment-transaction-schedule.rep.js'
import DefaultInteractorGatewayImpl from '../default-gateway.impl.js'
import type { PluggyInvestmentsGateway } from '../pluggy-investments.gateway.js'
import type { PluggyItemCredentialResolver } from '../pluggy-item-credential.resolver.js'

export default class DiscoverPluggyInvestmentScheduleImpl
  extends DefaultInteractorGatewayImpl
  implements DiscoverPluggyInvestmentScheduleGateway
{
  private readonly pluggyItemCredentialResolver: PluggyItemCredentialResolver
  private readonly pluggyInvestmentsGateway: PluggyInvestmentsGateway
  private readonly pluggyCredentialItemRep: PluggyCredentialItemRep
  private readonly pluggyInvestmentTransactionScheduleRep: PluggyInvestmentTransactionScheduleRep

  constructor(params: AppContainer) {
    super(params)
    this.pluggyItemCredentialResolver = params.pluggyItemCredentialResolver
    this.pluggyInvestmentsGateway = params.pluggyInvestmentsGateway
    this.pluggyCredentialItemRep = params.pluggyCredentialItemRep
    this.pluggyInvestmentTransactionScheduleRep = params.pluggyInvestmentTransactionScheduleRep
  }

  async readInvestmentsForItem(itemId: string, shouldAbort: () => boolean): Promise<DiscoveredInvestment[]> {
    const client = await this.pluggyItemCredentialResolver.clientFor(itemId)
    const pages = this.pluggyInvestmentsGateway.fetchInvestmentPages(itemId, client)
    const discovered: DiscoveredInvestment[] = []

    try {
      while (true) {
        if (shouldAbort()) {
          throw new ApplicationError('PLUGGY_ITEM_INGESTION_LEASE_LOST', { itemId })
        }
        const next = await pages.next()
        if (next.done) {
          break
        }
        for (const investment of next.value.results) {
          discovered.push({
            investmentId: investment.investmentId,
            updatedAt: investment.updatedAt,
          })
        }
      }
    } finally {
      await pages.return?.(undefined)
    }

    return discovered
  }

  async registerDiscoveredInvestments(
    itemId: string,
    investments: DiscoveredInvestment[],
    initialScheduleDelayMs: number,
  ): Promise<{ created: number; itemActive: boolean }> {
    await this.startProcess()
    try {
      // Lock de vínculo antes de gravar agendas (ordem única em READ COMMITTED).
      const active = await this.pluggyCredentialItemRep.lockActiveByItemId(itemId)
      if (!active) {
        await this.terminateProcess()
        return { created: 0, itemActive: false }
      }

      let createdCount = 0
      for (const investment of investments) {
        const result = await this.pluggyInvestmentTransactionScheduleRep.registerIfMissing({
          itemId,
          investmentId: investment.investmentId,
          delayMs: initialScheduleDelayMs,
          ...(investment.updatedAt !== undefined ? { sourceUpdatedAt: investment.updatedAt } : {}),
        })
        if (result.created) {
          createdCount++
        }
      }

      await this.terminateProcess()
      return { created: createdCount, itemActive: true }
    } catch (err) {
      await this.cancelProcess()
      throw err
    }
  }
}
