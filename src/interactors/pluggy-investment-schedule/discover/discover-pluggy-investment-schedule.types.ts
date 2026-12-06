import type { ApplicationError } from '../../../shared/application-error.js'
import type { LeaseGuard } from '../../../shared/lease-guard.js'
import type { DefaultGateway } from '../../default/default-gateway.js'

export interface DiscoveredInvestment {
  investmentId: string
  updatedAt: Date | undefined
}

export interface DiscoverPluggyInvestmentScheduleGateway extends DefaultGateway {
  readInvestmentsForItem(itemId: string, shouldAbort: () => boolean): Promise<DiscoveredInvestment[]>
  registerDiscoveredInvestments(
    itemId: string,
    investments: DiscoveredInvestment[],
    initialScheduleDelayMs: number,
  ): Promise<{ created: number; itemActive: boolean }>
}

export interface DiscoverPluggyInvestmentScheduleInput {
  itemId: string
  initialScheduleDelayMs: number
  leaseGuard?: LeaseGuard | undefined
  shouldStop?: (() => boolean) | undefined
}

export interface DiscoverPluggyInvestmentScheduleResult {
  discovered: number
  created: number
  skippedInactive: boolean
}

export interface DiscoverPluggyInvestmentScheduleOutput {
  data?: DiscoverPluggyInvestmentScheduleResult
  error?: ApplicationError
}
