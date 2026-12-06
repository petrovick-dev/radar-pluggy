import { Decimal } from 'decimal.js'
import { describe, expect, it, vi } from 'vitest'
import { DiscoverPluggyInvestmentScheduleInteractor } from '../../../../src/interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.interactor.js'
import type {
  DiscoveredInvestment,
  DiscoverPluggyInvestmentScheduleGateway,
} from '../../../../src/interactors/pluggy-investment-schedule/discover/discover-pluggy-investment-schedule.types.js'
import type { AppContainer } from '../../../../src/infra/bootstrap/register.js'
import { ApplicationError } from '../../../../src/shared/application-error.js'

function discoveredInvestment(
  investmentId: string,
  updatedAt?: Date,
): DiscoveredInvestment {
  return {
    investmentId,
    itemId: 'item-1',
    type: 'EQUITY',
    subtype: 'STOCK',
    name: `Ativo ${investmentId}`,
    code: investmentId.toUpperCase(),
    isin: undefined,
    currencyCode: 'BRL',
    balance: new Decimal('1000.00'),
    quantity: new Decimal('10'),
    amountOriginal: new Decimal('900.00'),
    status: 'ACTIVE',
    institutionName: 'BTG',
    institutionNumber: undefined,
    quotaDate: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt,
    issuerCnpj: undefined,
    number: undefined,
    amountWithdrawal: undefined,
    amountProfit: undefined,
    dueDate: undefined,
    issuer: undefined,
    issueDate: undefined,
    purchaseDate: undefined,
    rate: undefined,
    rateType: undefined,
    fixedAnnualRate: undefined,
    lastMonthRate: undefined,
    annualRate: undefined,
    lastTwelveMonthsRate: undefined,
    owner: undefined,
    metadata: undefined,
    raw: { id: investmentId },
  }
}

function fakeGateway(overrides: Partial<DiscoverPluggyInvestmentScheduleGateway> = {}): DiscoverPluggyInvestmentScheduleGateway {
  return {
    addContext: () => {},
    logInfo: () => {},
    logWarn: () => {},
    logError: () => {},
    readInvestmentsForItem: async () => [],
    registerDiscoveredInvestments: async (_itemId, investments) => ({
      created: investments.length,
      itemActive: true,
    }),
    ...overrides,
  }
}

describe('DiscoverPluggyInvestmentScheduleInteractor', () => {
  it('descobre investimentos do item e registra agendas', async () => {
    const registerSpy = vi.fn(async () => ({ created: 2, itemActive: true }))
    const interactor = new DiscoverPluggyInvestmentScheduleInteractor({
      discoverPluggyInvestmentScheduleImpl: fakeGateway({
        readInvestmentsForItem: async () => [
          discoveredInvestment('inv-1', new Date('2026-12-01T00:00:00.000Z')),
          discoveredInvestment('inv-2'),
        ],
        registerDiscoveredInvestments: registerSpy,
      }),
    } as unknown as AppContainer)

    const output = await interactor.execute({ itemId: 'item-1', initialScheduleDelayMs: 180_000 })

    expect(output.error).toBeUndefined()
    expect(output.data).toEqual({ discovered: 2, created: 2, skippedInactive: false })
    expect(registerSpy).toHaveBeenCalledWith(
      'item-1',
      expect.arrayContaining([expect.objectContaining({ investmentId: 'inv-1' })]),
      180_000,
    )
  })

  it('recusa antes de chamar a Pluggy quando lease já está perdido', async () => {
    const readSpy = vi.fn(async () => [])
    const interactor = new DiscoverPluggyInvestmentScheduleInteractor({
      discoverPluggyInvestmentScheduleImpl: fakeGateway({ readInvestmentsForItem: readSpy }),
    } as unknown as AppContainer)

    const output = await interactor.execute({
      itemId: 'item-1',
      initialScheduleDelayMs: 180_000,
      leaseGuard: { isLost: () => true },
    })

    expect(readSpy).not.toHaveBeenCalled()
    expect(output.error?.errorType).toBe('PLUGGY_ITEM_INGESTION_LEASE_LOST')
  })

  it('interrompe antes de gravar quando lease é perdido após leitura ou item virou inativo', async () => {
    let lost = false
    const registerSpy = vi.fn(async () => ({ created: 1, itemActive: true }))
    const interactorLost = new DiscoverPluggyInvestmentScheduleInteractor({
      discoverPluggyInvestmentScheduleImpl: fakeGateway({
        readInvestmentsForItem: async () => {
          lost = true
          return [discoveredInvestment('inv-1')]
        },
        registerDiscoveredInvestments: registerSpy,
      }),
    } as unknown as AppContainer)

    const lostResult = await interactorLost.execute({
      itemId: 'item-1',
      initialScheduleDelayMs: 180_000,
      leaseGuard: { isLost: () => lost },
    })
    expect(registerSpy).not.toHaveBeenCalled()
    expect(lostResult.error?.errorType).toBe('PLUGGY_ITEM_INGESTION_LEASE_LOST')

    const interactorInactive = new DiscoverPluggyInvestmentScheduleInteractor({
      discoverPluggyInvestmentScheduleImpl: fakeGateway({
        readInvestmentsForItem: async () => [discoveredInvestment('inv-1')],
        registerDiscoveredInvestments: async () => ({ created: 0, itemActive: false }),
      }),
    } as unknown as AppContainer)

    const inactiveResult = await interactorInactive.execute({ itemId: 'item-1', initialScheduleDelayMs: 180_000 })
    expect(inactiveResult.data).toEqual({ discovered: 1, created: 0, skippedInactive: true })
  })

  it('traduz erros inesperados para ApplicationError sem lançar exceção', async () => {
    const interactor = new DiscoverPluggyInvestmentScheduleInteractor({
      discoverPluggyInvestmentScheduleImpl: fakeGateway({
        readInvestmentsForItem: async () => {
          throw new Error('boom')
        },
      }),
    } as unknown as AppContainer)

    const output = await interactor.execute({ itemId: 'item-1', initialScheduleDelayMs: 180_000 })
    expect(output.error).toBeInstanceOf(ApplicationError)
    expect(output.error?.errorType).toBe('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_FAILED')
  })
})
