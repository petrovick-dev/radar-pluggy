import type { Decimal } from 'decimal.js'
import type { PluggyPositionMetadata } from '../../../entities/pluggy-position.js'
import type { ApplicationError } from '../../../shared/application-error.js'
import type { LeaseGuard } from '../../../shared/lease-guard.js'
import type { DefaultGateway } from '../../default/default-gateway.js'

export interface DiscoveredInvestment {
  investmentId: string
  itemId: string
  type: string
  subtype: string | undefined
  name: string
  code: string | undefined
  isin: string | undefined
  currencyCode: string
  balance: Decimal
  quantity: Decimal | undefined
  amountOriginal: Decimal | undefined
  value?: Decimal | undefined
  amount?: Decimal | undefined
  taxes?: Decimal | undefined
  taxes2?: Decimal | undefined
  status: string | undefined
  institutionName: string | undefined
  institutionNumber: string | undefined
  quotaDate: Date
  updatedAt: Date | undefined
  issuerCnpj: string | undefined
  number: string | undefined
  amountWithdrawal: Decimal | undefined
  amountProfit: Decimal | undefined
  dueDate: Date | undefined
  issuer: string | undefined
  issueDate: Date | undefined
  purchaseDate: Date | undefined
  rate: Decimal | undefined
  rateType: string | undefined
  fixedAnnualRate: Decimal | undefined
  lastMonthRate: Decimal | undefined
  annualRate: Decimal | undefined
  lastTwelveMonthsRate: Decimal | undefined
  owner: string | undefined
  metadata: PluggyPositionMetadata | undefined
  raw: Record<string, unknown>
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
