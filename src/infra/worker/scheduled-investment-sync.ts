import { ApplicationError } from '../../shared/application-error.js'
import type { AppContainerInstance } from '../bootstrap/register.js'
import { createScope } from '../bootstrap/scope.js'
import type { InvestmentSyncConfig } from '../config/config.js'
import { runWithCallContext } from '../tools/call-context.js'
import type { Logger } from '../tools/log/logger.js'
import { acquireLeaseWithHeartbeat } from './pluggy-item-ingestion.js'
import { drainInBackground } from './webhook-drainer.js'

export interface ScheduledInvestmentSyncHandle {
  stop: () => Promise<void>
}

// Orquestrador dos dois workers periódicos (spec 2026-12-06-0648-agendamento-transacoes-investimento):
// - Worker 1 (SCHEDULED_INVESTMENTS_SYNC): roda imediatamente na subida e repete a cada
//   `discoveryIntervalMs` sem sobreposição, alimentando a tabela de agendamento.
// - Worker 2 (SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC): roda a cada `transactionsIntervalMs` sem
//   sobreposição, consumindo lotes de `transactionsBatchSize` ativos elegíveis.
export function startScheduledInvestmentSync(
  container: AppContainerInstance,
  config: InvestmentSyncConfig,
): ScheduledInvestmentSyncHandle {
  let stopped = false
  let discoveryTimer: ReturnType<typeof setTimeout> | undefined
  let transactionsTimer: ReturnType<typeof setTimeout> | undefined
  let inFlightDiscovery: Promise<void> | undefined
  let inFlightTransactions: Promise<void> | undefined

  const scheduleNextDiscovery = () => {
    if (stopped) {
      return
    }
    discoveryTimer = setTimeout(() => {
      discoveryTimer = undefined
      triggerDiscovery()
    }, config.discoveryIntervalMs)
  }

  const triggerDiscovery = () => {
    if (stopped || inFlightDiscovery !== undefined) {
      return
    }
    inFlightDiscovery = runDiscoveryCycle(container, config, () => stopped)
      .catch((err: unknown) => {
        safeErrorLog(container, 'Falha inesperada no ciclo de descoberta agendada de ativos', err)
      })
      .finally(() => {
        inFlightDiscovery = undefined
        scheduleNextDiscovery()
      })
  }

  const scheduleNextTransactions = () => {
    if (stopped) {
      return
    }
    transactionsTimer = setTimeout(() => {
      transactionsTimer = undefined
      triggerTransactions()
    }, config.transactionsIntervalMs)
  }

  const triggerTransactions = () => {
    if (stopped || inFlightTransactions !== undefined) {
      return
    }
    inFlightTransactions = runTransactionsCycle(container, config, () => stopped)
      .catch((err: unknown) => {
        safeErrorLog(container, 'Falha inesperada no ciclo agendado de transações de investimento', err)
      })
      .finally(() => {
        inFlightTransactions = undefined
        scheduleNextTransactions()
      })
  }

  // Worker 1 executa imediatamente na subida; Worker 2 agenda no primeiro intervalo.
  triggerDiscovery()
  scheduleNextTransactions()

  const waitInFlight = () => {
    const pending = [inFlightDiscovery, inFlightTransactions].filter(
      (promise): promise is Promise<void> => promise !== undefined,
    )
    return Promise.allSettled(pending).then(() => undefined)
  }

  return {
    stop: async () => {
      if (stopped) {
        await waitInFlight()
        return
      }
      stopped = true
      if (discoveryTimer !== undefined) {
        clearTimeout(discoveryTimer)
        discoveryTimer = undefined
      }
      if (transactionsTimer !== undefined) {
        clearTimeout(transactionsTimer)
        transactionsTimer = undefined
      }
      await waitInFlight()
    },
  }
}

export async function runDiscoveryCycle(
  container: AppContainerInstance,
  config: InvestmentSyncConfig,
  shouldStop: () => boolean,
): Promise<void> {
  const listScope = createScope(container)
  const logger = listScope.resolve('logger')
  logger.addContext({ messageType: 'SCHEDULED_INVESTMENTS_SYNC_CYCLE' })

  const activeItemIds = await listScope.resolve('pluggyCredentialItemRep').findAllActiveItemIds()

  for (const itemId of activeItemIds) {
    if (shouldStop()) {
      break
    }
    await discoverItemWithLease(container, itemId, config.scheduleDelayMs, shouldStop, logger)
  }
}

async function discoverItemWithLease(
  container: AppContainerInstance,
  itemId: string,
  scheduleDelayMs: number,
  shouldStop: () => boolean,
  cycleLogger: Logger,
): Promise<void> {
  await runWithCallContext({ trigger: 'SCHEDULED_INVESTMENTS_SYNC' }, async () => {
    const scope = createScope(container)
    const leaseRep = scope.resolve('pluggyItemIngestionLeaseRep')
    const logger = scope.resolve('logger')
    logger.addContext({ messageType: 'SCHEDULED_INVESTMENTS_SYNC', itemId })

    const lease = await acquireLeaseWithHeartbeat(leaseRep, itemId, 'SCHEDULED_INVESTMENTS_SYNC', () => logger)
    if (lease === undefined) {
      logger.info('Item ocupado por outro trigger, descoberta agendada ignorou item neste ciclo')
      return
    }

    try {
      const result = await scope.resolve('discoverPluggyInvestmentScheduleInteractor').execute({
        itemId,
        initialScheduleDelayMs: scheduleDelayMs,
        leaseGuard: lease.guard,
        shouldStop,
      })
      if (result.error) {
        if (
          !(
            result.error instanceof ApplicationError &&
            result.error.errorType === 'PLUGGY_INVESTMENT_SCHEDULE_DISCOVERY_STOPPED'
          )
        ) {
          cycleLogger.error('Descoberta agendada do item terminou com erro', { itemId, err: result.error })
        }
      }
    } finally {
      lease.stopHeartbeat()
      await leaseRep.release(itemId, lease.fencingToken)

      if (!shouldStop()) {
        try {
          const pendingWebhooks = await scope.resolve('pluggyWebhookEventRep').countPendingForItem(itemId)
          if (pendingWebhooks > 0) {
            drainInBackground(container, 'WEBHOOK', (err) => {
              safeErrorLog(container, 'Falha ao redrenar webhook pendente após descoberta de ativos', err)
            })
          }
        } catch (err) {
          safeErrorLog(container, 'Falha ao verificar webhooks pendentes após descoberta de ativos', err)
        }
      }
    }
  })
}

export async function runTransactionsCycle(
  container: AppContainerInstance,
  config: InvestmentSyncConfig,
  shouldStop: () => boolean,
): Promise<void> {
  await runWithCallContext({ trigger: 'SCHEDULED_INVESTMENT_TRANSACTIONS_SYNC' }, async () => {
    const scope = createScope(container)
    const logger = scope.resolve('logger')
    const result = await scope.resolve('syncPluggyInvestmentTransactionInteractor').execute({
      batchSize: config.transactionsBatchSize,
      scheduleDelayMs: config.scheduleDelayMs,
      shouldStop,
    })
    if (result.error) {
      logger.error('Ciclo agendado de transações de investimento falhou', { err: result.error })
    }
  })
}

function safeErrorLog(container: AppContainerInstance, message: string, err: unknown): void {
  try {
    createScope(container).resolve('logger').error(message, { err })
  } catch {
    // Sem throw em fallback de log de worker
  }
}
