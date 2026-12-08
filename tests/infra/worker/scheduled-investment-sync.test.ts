import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppContainerInstance } from '../../../src/infra/bootstrap/register.js'
import { currentCallContext } from '../../../src/infra/tools/call-context.js'
import { createLogger } from '../../../src/infra/tools/log/logger.js'
import {
  runDiscoveryCycle,
  runTransactionsCycle,
  startScheduledInvestmentSync,
} from '../../../src/infra/worker/scheduled-investment-sync.js'
import { ApplicationError } from '../../../src/shared/application-error.js'

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('scheduled-investment-sync worker', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('dispara Worker 1 na subida com CallContext correto, redrena webhook pendente ao liberar lease e evita sobreposição', async () => {
    const triggersSeen: string[] = []
    let releaseDiscovery!: () => void
    let pendingWebhooks = 1
    const webhookExecuteCalls: number[] = []
    let transactionsCycles = 0

    const rootContainer = {
      createScope: () => ({
        register: () => {},
        resolve: (key: string) => {
          if (key === 'logger') {
            return { addContext: () => {}, info: () => {}, warn: () => {}, error: () => {} }
          }
          if (key === 'pluggyCredentialItemRep') {
            return { findAllActiveItemIds: async () => ['item-1'] }
          }
          if (key === 'pluggyItemIngestionLeaseRep') {
            return {
              tryAcquire: async () => 1,
              renew: async () => true,
              release: async () => true,
            }
          }
          if (key === 'discoverPluggyInvestmentScheduleInteractor') {
            return {
              execute: async () => {
                triggersSeen.push(currentCallContext()?.trigger ?? '')
                await new Promise<void>((resolve) => {
                  releaseDiscovery = resolve
                })
                return { data: { discovered: 1, created: 1, skippedInactive: false } }
              },
            }
          }
          if (key === 'pluggyWebhookEventRep') {
            return {
              countPendingForItem: async () => pendingWebhooks,
              reclaimExpiredLeases: async () => 0,
              claimNextPending: async () => {
                webhookExecuteCalls.push(1)
                return undefined
              },
            }
          }
          if (key === 'syncPluggyInvestmentTransactionInteractor') {
            return {
              execute: async () => {
                triggersSeen.push(currentCallContext()?.trigger ?? '')
                transactionsCycles++
                return {
                  data: {
                    schedulesProcessed: 0,
                    schedulesFailed: 0,
                    schedulesDeactivated: 0,
                    transactionsObserved: 0,
                    newTransactionsCreated: 0,
                  },
                }
              },
            }
          }
          throw new Error(`unexpected key ${key}`)
        },
      }),
    } as unknown as AppContainerInstance

    const handle = startScheduledInvestmentSync(rootContainer, {
      enabled: true,
      discoveryIntervalMs: 30,
      transactionsIntervalMs: 25,
      transactionsBatchSize: 10,
      scheduleDelayMs: 180_000,
    })

    // Aguarda Worker 1 iniciar imediatamente no boot e prender em releaseDiscovery.
    await flushPromises()
    await flushPromises()
    expect(triggersSeen).toContain('SCHEDULED_INVESTMENTS_SYNC')

    // Mesmo esperando além de discoveryIntervalMs, Worker 1 não sobrepõe enquanto em voo;
    // Worker 2 dispara no seu intervalo.
    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(triggersSeen.filter((t) => t === 'SCHEDULED_INVESTMENTS_SYNC')).toHaveLength(1)
    expect(transactionsCycles).toBeGreaterThanOrEqual(1)

    // Libera Worker 1 → dispara redrenagem para o webhook pendente.
    releaseDiscovery()
    await flushPromises()
    await flushPromises()
    expect(webhookExecuteCalls.length).toBeGreaterThanOrEqual(1)
    pendingWebhooks = 0

    await handle.stop()
    const cyclesAfterStop = transactionsCycles
    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(transactionsCycles).toBe(cyclesAfterStop)
  })

  it('stop() sinaliza interrupção para execução em voo, aguarda encerramento e não rearma timers', async () => {
    let observedShouldStop: (() => boolean) | undefined
    let finishInFlight!: () => void
    let finished = false

    const rootContainer = {
      createScope: () => ({
        register: () => {},
        resolve: (key: string) => {
          if (key === 'logger') {
            return { addContext: () => {}, info: () => {}, warn: () => {}, error: () => {} }
          }
          if (key === 'pluggyCredentialItemRep') {
            return { findAllActiveItemIds: async () => ['item-1'] }
          }
          if (key === 'pluggyItemIngestionLeaseRep') {
            return {
              tryAcquire: async () => 1,
              renew: async () => true,
              release: async () => true,
            }
          }
          if (key === 'discoverPluggyInvestmentScheduleInteractor') {
            return {
              execute: async (input: { shouldStop?: () => boolean }) => {
                observedShouldStop = input.shouldStop
                await new Promise<void>((resolve) => {
                  finishInFlight = resolve
                })
                finished = true
                return { data: { discovered: 0, created: 0, skippedInactive: false } }
              },
            }
          }
          if (key === 'pluggyWebhookEventRep') {
            return { countPendingForItem: async () => 0 }
          }
          return {}
        },
      }),
    } as unknown as AppContainerInstance

    const handle = startScheduledInvestmentSync(rootContainer, {
      enabled: true,
      discoveryIntervalMs: 1000,
      transactionsIntervalMs: 1000,
      transactionsBatchSize: 10,
      scheduleDelayMs: 180_000,
    })

    await flushPromises()
    await flushPromises()
    expect(observedShouldStop?.()).toBe(false)

    const stopPromise = handle.stop()
    expect(observedShouldStop?.()).toBe(true)
    expect(finished).toBe(false)

    finishInFlight()
    await stopPromise
    expect(finished).toBe(true)
  })

  it('loga extra.error completo em erros de descoberta/transações com createLogger real e ignora parada voluntária', async () => {
    const written: Record<string, unknown>[] = []
    let discoveryReturn: { error?: ApplicationError; data?: unknown } = {
      error: new ApplicationError('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_FAILED', { itemId: 'item-1' }),
    }

    const rootContainer = {
      createScope: () => {
        const logger = createLogger((_level, line) => {
          written.push(JSON.parse(line) as Record<string, unknown>)
        })
        return {
          register: () => {},
          resolve: (key: string) => {
            if (key === 'logger') return logger
            if (key === 'pluggyCredentialItemRep') return { findAllActiveItemIds: async () => ['item-1'] }
            if (key === 'pluggyItemIngestionLeaseRep') {
              return { tryAcquire: async () => 1, renew: async () => true, release: async () => true }
            }
            if (key === 'discoverPluggyInvestmentScheduleInteractor') {
              return { execute: async () => discoveryReturn }
            }
            if (key === 'pluggyWebhookEventRep') return { countPendingForItem: async () => 0 }
            if (key === 'syncPluggyInvestmentTransactionInteractor') {
              return {
                execute: async () => ({
                  error: new ApplicationError('PLUGGY_INVESTMENT_TRANSACTION_BATCH_FAILED'),
                }),
              }
            }
            throw new Error(`unexpected key ${key}`)
          },
        }
      },
    } as unknown as AppContainerInstance

    const config = {
      enabled: true,
      discoveryIntervalMs: 1000,
      transactionsIntervalMs: 1000,
      transactionsBatchSize: 10,
      scheduleDelayMs: 180_000,
    }

    await runDiscoveryCycle(rootContainer, config, () => false)
    await runTransactionsCycle(rootContainer, config, () => false)

    const errorLogs = written.filter((entry) => entry.level === 'error')
    expect(errorLogs).toHaveLength(2)
    expect(errorLogs[0]).toMatchObject({
      level: 'error',
      messageType: 'SCHEDULED_INVESTMENTS_SYNC_CYCLE',
      message: 'Descoberta agendada do item terminou com erro',
      extra: {
        itemId: 'item-1',
        error: {
          name: 'ApplicationError',
          errorType: 'PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_FAILED',
          message: 'PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_FAILED',
          stack: expect.stringContaining('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_FAILED'),
        },
      },
    })
    expect(errorLogs[1]).toMatchObject({
      level: 'error',
      message: 'Ciclo agendado de transações de investimento falhou',
      extra: {
        error: {
          name: 'ApplicationError',
          errorType: 'PLUGGY_INVESTMENT_TRANSACTION_BATCH_FAILED',
          message: 'PLUGGY_INVESTMENT_TRANSACTION_BATCH_FAILED',
          stack: expect.stringContaining('PLUGGY_INVESTMENT_TRANSACTION_BATCH_FAILED'),
        },
      },
    })

    written.length = 0
    discoveryReturn = {
      error: new ApplicationError('PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_STOPPED', { itemId: 'item-1' }),
    }
    await runDiscoveryCycle(rootContainer, config, () => false)
    expect(written.filter((entry) => entry.level === 'error')).toEqual([])
  })
})
