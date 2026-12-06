import type { Decimal } from 'decimal.js'
import type { PluggyPosition } from '../../../entities/pluggy-position.js'
import type { AppContainer } from '../../../infra/bootstrap/register.js'
import type {
  DiscoveredInvestment,
  DiscoverPluggyInvestmentScheduleGateway,
} from '../../../interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.types.js'
import { ApplicationError } from '../../../shared/application-error.js'
import type { PluggyCredentialItemRep } from '../../repositories/pluggy-credential-item.rep.js'
import type { PluggyInvestmentTransactionScheduleRep } from '../../repositories/pluggy-investment-transaction-schedule.rep.js'
import type { PluggyPositionRawRep } from '../../repositories/pluggy-position-raw.rep.js'
import type { PluggyPositionSnapshotRep } from '../../repositories/pluggy-position-snapshot.rep.js'
import type { PluggyPositionRep } from '../../repositories/pluggy-position.rep.js'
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
  private readonly pluggyPositionRep: PluggyPositionRep
  private readonly pluggyPositionSnapshotRep: PluggyPositionSnapshotRep
  private readonly pluggyPositionRawRep: PluggyPositionRawRep

  constructor(params: AppContainer) {
    super(params)
    this.pluggyItemCredentialResolver = params.pluggyItemCredentialResolver
    this.pluggyInvestmentsGateway = params.pluggyInvestmentsGateway
    this.pluggyCredentialItemRep = params.pluggyCredentialItemRep
    this.pluggyInvestmentTransactionScheduleRep = params.pluggyInvestmentTransactionScheduleRep
    this.pluggyPositionRep = params.pluggyPositionRep
    this.pluggyPositionSnapshotRep = params.pluggyPositionSnapshotRep
    this.pluggyPositionRawRep = params.pluggyPositionRawRep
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
        discovered.push(...next.value.results)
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
      // Lock de vínculo antes de gravar posições e agendas (ordem única em READ COMMITTED).
      const active = await this.pluggyCredentialItemRep.lockActiveByItemId(itemId)
      if (!active) {
        await this.terminateProcess()
        return { created: 0, itemActive: false }
      }

      const existingRows = await this.pluggyPositionRep.findByItemIds([itemId])
      const existingByInvestmentId = new Map(existingRows.map((pos) => [pos.getInvestmentId(), pos]))
      const syncedAt = new Date()

      let createdCount = 0
      for (const investment of investments) {
        const existing = existingByInvestmentId.get(investment.investmentId)
        await this.pluggyPositionRep.save(investment)
        await this.pluggyPositionSnapshotRep.save({
          itemId: investment.itemId,
          investmentId: investment.investmentId,
          quotaDate: investment.quotaDate,
          balance: investment.balance,
          quantity: investment.quantity,
          amountOriginal: investment.amountOriginal,
          ...(investment.value !== undefined ? { value: investment.value } : {}),
          ...(investment.amount !== undefined ? { amount: investment.amount } : {}),
          ...(investment.taxes !== undefined ? { taxes: investment.taxes } : {}),
          ...(investment.taxes2 !== undefined ? { taxes2: investment.taxes2 } : {}),
          currencyCode: investment.currencyCode,
          syncedAt,
        })

        // Registra raw na auditoria somente quando o ativo é novo ou quando o retrato mudou.
        if (!existing || hasPositionChanged(existing, investment)) {
          await this.pluggyPositionRawRep.save({
            itemId: investment.itemId,
            investmentId: investment.investmentId,
            rawPayload: investment.raw,
            capturedAt: syncedAt,
          })
        }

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

      await this.pluggyPositionRep.reconcile(
        itemId,
        investments.map((investment) => investment.investmentId),
      )

      await this.terminateProcess()
      return { created: createdCount, itemActive: true }
    } catch (err) {
      await this.cancelProcess()
      throw err
    }
  }
}

function hasPositionChanged(existing: PluggyPosition, incoming: DiscoveredInvestment): boolean {
  return (
    existing.getQuotaDate().getTime() !== incoming.quotaDate.getTime() ||
    !existing.getBalance().equals(incoming.balance) ||
    !decimalsEqual(existing.getQuantity(), incoming.quantity) ||
    !decimalsEqual(existing.getValue(), incoming.value) ||
    !decimalsEqual(existing.getAmount(), incoming.amount) ||
    existing.getStatus() !== incoming.status ||
    existing.getCode() !== incoming.code ||
    existing.getName() !== incoming.name ||
    existing.getIsin() !== incoming.isin
  )
}

function decimalsEqual(a: Decimal | undefined, b: Decimal | undefined): boolean {
  if (a === undefined && b === undefined) {
    return true
  }
  if (a === undefined || b === undefined) {
    return false
  }
  return a.equals(b)
}
