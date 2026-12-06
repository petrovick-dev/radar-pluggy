import { describe, expect, it } from 'vitest'
import { PluggyInvestmentTransactionSchedule } from '../../src/entities/pluggy-investment-transaction-schedule.js'
import { ApplicationError } from '../../src/shared/application-error.js'

describe('PluggyInvestmentTransactionSchedule', () => {
  const baseDate = new Date('2026-12-06T10:00:00.000Z')

  it('nasce em PENDING na página 1 com attempts = 0 e valida campos obrigatórios', () => {
    const schedule = PluggyInvestmentTransactionSchedule.create({
      itemId: 'item-1',
      investmentId: 'inv-1',
      nextRunAt: baseDate,
    })

    expect(schedule.getState()).toBe('PENDING')
    expect(schedule.getNextPage()).toBe(1)
    expect(schedule.getAttempts()).toBe(0)
    expect(schedule.getNextRunAt()).toEqual(baseDate)
    expect(schedule.getLastSyncedAt()).toBeUndefined()
    expect(schedule.getLastError()).toBeUndefined()
  })

  it('recusa propriedades inesperadas em create e campos obrigatórios ausentes', () => {
    expect(() =>
      PluggyInvestmentTransactionSchedule.create({
        itemId: 'item-1',
        investmentId: 'inv-1',
        nextRunAt: baseDate,
        extra: true,
      } as never),
    ).toThrowError(ApplicationError)

    expect(() =>
      PluggyInvestmentTransactionSchedule.create({
        itemId: '   ',
        investmentId: 'inv-1',
        nextRunAt: baseDate,
      }),
    ).toThrowError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_ITEM_ID_MISSING')

    expect(() =>
      PluggyInvestmentTransactionSchedule.create({
        itemId: 'item-1',
        investmentId: '',
        nextRunAt: baseDate,
      }),
    ).toThrowError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_INVESTMENT_ID_MISSING')
  })

  it('reconstitui validando vocabulário fechado de state e nextPage >= 1', () => {
    expect(() =>
      PluggyInvestmentTransactionSchedule.reconstitute({
        id: 1,
        itemId: 'item-1',
        investmentId: 'inv-1',
        state: 'UNKNOWN',
        nextPage: 1,
        nextRunAt: baseDate,
        attempts: 0,
      }),
    ).toThrowError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_STATE_UNKNOWN')

    expect(() =>
      PluggyInvestmentTransactionSchedule.reconstitute({
        id: 1,
        itemId: 'item-1',
        investmentId: 'inv-1',
        state: 'PENDING',
        nextPage: 0,
        nextRunAt: baseDate,
        attempts: 0,
      }),
    ).toThrowError('PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_NEXT_PAGE_INVALID')
  })

  it('controla elegibilidade e transições startExecution, advancePage, completeExecution, failExecution e deactivate', () => {
    const schedule = PluggyInvestmentTransactionSchedule.reconstitute({
      id: 42,
      itemId: 'item-1',
      investmentId: 'inv-1',
      state: 'PENDING',
      nextPage: 1,
      nextRunAt: baseDate,
      attempts: 0,
    })

    expect(schedule.isEligibleAt(baseDate)).toBe(true)
    expect(schedule.isEligibleAt(new Date(baseDate.getTime() - 1))).toBe(false)

    const running = schedule.startExecution(baseDate, 180_000)
    expect(running.getState()).toBe('RUNNING')
    expect(running.getNextRunAt()).toEqual(new Date(baseDate.getTime() + 180_000))

    const page2 = running.advancePage(2)
    expect(page2.getNextPage()).toBe(2)

    const partialDone = page2.completeExecution(baseDate, new Date(baseDate.getTime() + 5_000), 180_000, false)
    expect(partialDone.getState()).toBe('PENDING')
    expect(partialDone.getNextPage()).toBe(1)
    expect(partialDone.getLastSyncedAt()).toBeUndefined()

    const fullDone = running.completeExecution(baseDate, new Date(baseDate.getTime() + 5_000), 180_000, true)
    expect(fullDone.getState()).toBe('DONE')
    expect(fullDone.getNextPage()).toBe(1)
    expect(fullDone.getLastSyncedAt()).toEqual(new Date(baseDate.getTime() + 5_000))
    expect(fullDone.getNextRunAt()).toEqual(new Date(baseDate.getTime() + 185_000))
    expect(fullDone.getAttempts()).toBe(0)

    const failed = page2.failExecution(new Date(baseDate.getTime() + 10_000), 180_000, 'PLUGGY_TIMEOUT', false)
    expect(failed.getState()).toBe('FAILED')
    expect(failed.getNextPage()).toBe(2)
    expect(failed.getAttempts()).toBe(1)
    expect(failed.getLastError()).toBe('PLUGGY_TIMEOUT')

    const resetFailed = page2.failExecution(new Date(baseDate.getTime() + 10_000), 180_000, 'RESET', true)
    expect(resetFailed.getNextPage()).toBe(1)

    const inactive = schedule.deactivate()
    expect(inactive.isEligibleAt(new Date(baseDate.getTime() + 999_999))).toBe(false)
    expect(() => inactive.startExecution(baseDate, 180_000)).toThrowError(
      'PLUGGY_INVESTMENT_TRANSACTION_SCHEDULE_INACTIVE',
    )
  })
})
