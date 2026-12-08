import { describe, expect, it, vi } from 'vitest'
import { drainPluggyWebhookEvents } from '../../../src/infra/worker/webhook-drainer.js'
import type { AppContainerInstance } from '../../../src/infra/bootstrap/register.js'
import { PluggyWebhookEvent } from '../../../src/entities/pluggy-webhook-event.js'
import { ApplicationError } from '../../../src/shared/application-error.js'
import { currentCallContext } from '../../../src/infra/tools/call-context.js'
import { createLogger } from '../../../src/infra/tools/log/logger.js'

const ITEM_ID = '00000000-0000-0000-0000-000000000001'
const LEASE = new Date('2026-09-03T10:10:00.000Z')

function event(id: number, tipo = 'item/updated', itemId = ITEM_ID) {
  return PluggyWebhookEvent.reconstitute({
    id,
    eventId: `evt-${id}`,
    itemId,
    event: tipo,
    state: 'PROCESSING',
    attempts: 1,
  })
}

type Calls = {
  ran: string[]
  succeeded: number[]
  released: { id: number; errorSummary: string }[]
  reclaims: number
  claimedExcluding: string[][]
  itemLeaseAcquired: { itemId: string; trigger: string }[]
  itemLeaseReleased: string[]
  markedInactive: string[]
  observationsRefreshed: string[]
  contextsSeen: { trigger: string | undefined; webhookEventId: string | undefined }[]
}

// A orquestração do webhook vive no worker (tasks.md 7.4) — então é aqui que ela é testada. O
// container é fake: cada iteração resolve o rep e os colaboradores do escopo, incluindo o lease de
// ingestão compartilhado que `runPluggyItemIngestion` também resolve por dentro.
function buildContainer(
  queue: (ReturnType<typeof event> | undefined)[],
  outcomes: {
    position?: unknown
    history?: unknown
    itemLeaseBusyFor?: Set<string>
    leaseReleasedBeforeIsHeld?: boolean
    inactiveItemIds?: Set<string>
  } = {},
) {
  const calls: Calls = {
    ran: [],
    succeeded: [],
    released: [],
    reclaims: 0,
    claimedExcluding: [],
    itemLeaseAcquired: [],
    itemLeaseReleased: [],
    markedInactive: [],
    observationsRefreshed: [],
    contextsSeen: [],
  }
  const recordContext = (): void => {
    const ctx = currentCallContext()
    calls.contextsSeen.push({ trigger: ctx?.trigger, webhookEventId: ctx?.webhookEventId })
  }
  let next = 0
  let fencingCounter = 0
  const busyFor = outcomes.itemLeaseBusyFor ?? new Set<string>()

  const itemLeaseRep = {
    tryAcquire: async (itemId: string, trigger: string) => {
      calls.itemLeaseAcquired.push({ itemId, trigger })
      if (busyFor.has(itemId)) return undefined
      fencingCounter++
      return fencingCounter
    },
    renew: async () => true,
    isHeld: async (itemId: string) => {
      if (outcomes.leaseReleasedBeforeIsHeld) {
        return false
      }
      return busyFor.has(itemId)
    },
    release: async (itemId: string) => {
      calls.itemLeaseReleased.push(itemId)
      return true
    },
  }

  const scope = {
    register: () => {},
    resolve: (key: string) => {
      if (key === 'logger') {
        return { addContext: () => {}, info: () => {}, warn: () => {}, error: () => {} }
      }
      if (key === 'pluggyWebhookEventRep') {
        return {
          reclaimExpiredLeases: async () => {
            calls.reclaims++
            return 0
          },
          claimNextPending: async (_now: Date, excludeItemIds: string[] = []) => {
            calls.claimedExcluding.push(excludeItemIds)
            const claimed = queue[next]
            next++
            return claimed ? { event: claimed, leaseToken: LEASE } : undefined
          },
          markSucceeded: async (id: number) => {
            calls.succeeded.push(id)
            return true
          },
          releaseToPending: async (id: number, errorSummary: string) => {
            calls.released.push({ id, errorSummary })
            return true
          },
        }
      }
      if (key === 'pluggyItemIngestionLeaseRep') {
        return itemLeaseRep
      }
      if (key === 'pluggyCredentialItemRep') {
        return {
          markInactive: async (itemId: string) => {
            recordContext()
            calls.markedInactive.push(itemId)
          },
          findByItemId: async (itemId: string) => {
            const inactiveAt = outcomes.inactiveItemIds?.has(itemId) ? new Date('2026-09-01T00:00:00.000Z') : undefined
            return { itemId, inactiveAt }
          },
        }
      }
      if (key === 'pluggyItemStateResolver') {
        return {
          read: async (itemId: string) => {
            recordContext()
            calls.observationsRefreshed.push(itemId)
            return {}
          },
        }
      }
      if (key === 'syncPluggyPositionInteractor') {
        return {
          execute: async () => {
            recordContext()
            calls.ran.push('position')
            return outcomes.position ?? { data: { synced: true, positionsSynced: 1 } }
          },
        }
      }
      return {
        execute: async () => {
          calls.ran.push('history')
          return outcomes.history ?? { data: { loaded: true, sourcesScanned: 1, transactionsObserved: 2, sourcesRefused: [] } }
        },
      }
    },
  }

  const container = { createScope: () => scope } as unknown as AppContainerInstance
  return { container, calls }
}

describe('drainPluggyWebhookEvents', () => {
  it('FULL_INGESTION: adquire o lease com o trigger recebido, roda posição e histórico, libera e marca sucesso', async () => {
    const { container, calls } = buildContainer([event(1), event(2), undefined])

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(2)
    expect(calls.ran).toEqual(['position', 'history', 'position', 'history'])
    expect(calls.succeeded).toEqual([1, 2])
    expect(calls.itemLeaseAcquired.every((a) => a.trigger === 'WEBHOOK')).toBe(true)
    expect(calls.itemLeaseReleased).toEqual([ITEM_ID, ITEM_ID])
  })

  it('trigger recebido nunca é fixado internamente: BOOT_RECOVERY aparece na aquisição do lease', async () => {
    const { container, calls } = buildContainer([event(1), undefined])

    await drainPluggyWebhookEvents(container, 'BOOT_RECOVERY')

    expect(calls.itemLeaseAcquired).toEqual([{ itemId: ITEM_ID, trigger: 'BOOT_RECOVERY' }])
  })

  it('tasks.md 8.8: runWithCallContext propaga trigger e webhookEventId até o trabalho de FULL_INGESTION', async () => {
    const { container, calls } = buildContainer([event(1), undefined])

    await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(calls.contextsSeen).toEqual([{ trigger: 'WEBHOOK', webhookEventId: '1' }])
  })

  it('tasks.md 7.7/8.8: BOOT_RECOVERY chega ao contexto de chamada, distinto de WEBHOOK, na mesma função de drenagem', async () => {
    const { container, calls } = buildContainer([event(4, 'item/error'), undefined])

    await drainPluggyWebhookEvents(container, 'BOOT_RECOVERY')

    expect(calls.contextsSeen).toEqual([{ trigger: 'BOOT_RECOVERY', webhookEventId: '4' }])
  })

  it('TERMINAL também roda dentro do contexto de chamada, com o webhookEventId daquele evento', async () => {
    const { container, calls } = buildContainer([event(3, 'item/deleted'), undefined])

    await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(calls.contextsSeen).toEqual([{ trigger: 'WEBHOOK', webhookEventId: '3' }])
  })

  it('devolve lease de EVENTO vencido à fila antes de cada claim', async () => {
    const { container, calls } = buildContainer([event(1), undefined])

    await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(calls.reclaims).toBeGreaterThanOrEqual(1)
  })

  it('fila vazia não faz trabalho nenhum', async () => {
    const { container, calls } = buildContainer([undefined])

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(0)
    expect(calls.ran).toEqual([])
  })

  it('evento IGNORED é concluído sem carga, para não girar na fila', async () => {
    const { container, calls } = buildContainer([event(9, 'connector/status_updated'), undefined])

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(1)
    expect(calls.ran).toEqual([])
    expect(calls.succeeded).toEqual([9])
  })

  it('TERMINAL (item/deleted) marca o vínculo inativo sem tentar reler, nunca chama Position/History', async () => {
    const { container, calls } = buildContainer([event(3, 'item/deleted'), undefined])

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(1)
    expect(calls.markedInactive).toEqual([ITEM_ID])
    expect(calls.ran).toEqual([])
    expect(calls.succeeded).toEqual([3])
  })

  // Revisão do PR #14: `item/deleted` é terminal — um evento não-terminal atrasado do MESMO item
  // (chegando depois que o vínculo já foi marcado inativo, inclusive por um `item/deleted` de uma
  // passada anterior) nunca reativa o Item nem gasta uma chamada real à Pluggy.
  it('item já inativo: item/updated atrasado conclui sem fetchItem, sem Position, sem History', async () => {
    const { container, calls } = buildContainer([event(5, 'item/updated'), undefined], {
      inactiveItemIds: new Set([ITEM_ID]),
    })

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(1)
    expect(calls.succeeded).toEqual([5])
    expect(calls.ran).toEqual([])
    expect(calls.observationsRefreshed).toEqual([])
    expect(calls.itemLeaseAcquired).toEqual([])
    expect(calls.markedInactive).toEqual([])
  })

  it('item já inativo: item/error (OBSERVATION_REFRESH) atrasado conclui sem reler o estado observado', async () => {
    const { container, calls } = buildContainer([event(6, 'item/error'), undefined], {
      inactiveItemIds: new Set([ITEM_ID]),
    })

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(1)
    expect(calls.succeeded).toEqual([6])
    expect(calls.observationsRefreshed).toEqual([])
  })

  it('OBSERVATION_REFRESH (item/error) só releem o estado observado, sem lease nem Position/History', async () => {
    const { container, calls } = buildContainer([event(4, 'item/error'), undefined])

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(1)
    expect(calls.observationsRefreshed).toEqual([ITEM_ID])
    expect(calls.ran).toEqual([])
    expect(calls.itemLeaseAcquired).toEqual([])
  })

  it('lease de item ocupado: evento permanece pendente e a passada segue para candidato de item diferente', async () => {
    const outroItem = '00000000-0000-0000-0000-000000000002'
    const { container, calls } = buildContainer(
      [event(1, 'item/updated', ITEM_ID), event(2, 'item/updated', outroItem), undefined],
      { itemLeaseBusyFor: new Set([ITEM_ID]) },
    )

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(calls.released).toEqual([{ id: 1, errorSummary: 'PLUGGY_ITEM_INGESTION_IN_PROGRESS' }])
    // O segundo claim exclui o item já sabido ocupado nesta passada.
    expect(calls.claimedExcluding[1]).toEqual([ITEM_ID])
    expect(processed).toBe(1)
    expect(calls.succeeded).toEqual([2])
  })

  it('se o lease for liberado durante releaseToPending, não adiciona o item em itemsBusyThisPass para permitir retomada imediata', async () => {
    const { container, calls } = buildContainer([event(1, 'item/updated', ITEM_ID), undefined], {
      itemLeaseBusyFor: new Set([ITEM_ID]),
      leaseReleasedBeforeIsHeld: true,
    })

    await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(calls.released).toEqual([{ id: 1, errorSummary: 'PLUGGY_ITEM_INGESTION_IN_PROGRESS' }])
    expect(calls.claimedExcluding[1]).toEqual([])
  })

  it('falha na posição não impede o histórico (D15), mas marca falha parcial e para a passada', async () => {
    const { container, calls } = buildContainer([event(1), event(2)], {
      position: { error: new ApplicationError('PLUGGY_ITEMS_UPSTREAM_ERROR', { status: 500 }) },
    })

    const processed = await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(processed).toBe(0)
    expect(calls.ran).toEqual(['position', 'history'])
    expect(calls.released).toEqual([{ id: 1, errorSummary: 'PLUGGY_ITEM_INGESTION_PARTIAL_FAILURE' }])
    expect(calls.itemLeaseReleased).toEqual([ITEM_ID])
    // Parou a passada em vez de insistir: o evento 2 não foi tocado.
    expect(calls.succeeded).toEqual([])
  })

  it('falha no histórico não impede a posição (D15), devolve à fila mesmo com a posição já sincronizada', async () => {
    const { container, calls } = buildContainer([event(1), undefined], {
      history: { error: new ApplicationError('PLUGGY_TRANSACTIONS_UPSTREAM_ERROR', { status: 502 }) },
    })

    await drainPluggyWebhookEvents(container, 'WEBHOOK')

    expect(calls.ran).toEqual(['position', 'history'])
    expect(calls.released).toEqual([{ id: 1, errorSummary: 'PLUGGY_ITEM_INGESTION_PARTIAL_FAILURE' }])
  })

  it('falha parcial com createLogger real: loga extra.error antes de devolver à fila e emite warn quando lease foi perdido', async () => {
    const written: Record<string, unknown>[] = []
    const eventsOrder: string[] = []
    let releaseReturns = true
    let loggerThrows = false

    const makeContainer = () =>
      ({
        createScope: () => ({
          register: () => {},
          resolve: (key: string) => {
            if (key === 'logger') {
              return createLogger((level, line) => {
                eventsOrder.push(`log:${level}`)
                if (loggerThrows) {
                  throw new Error('writer falhou')
                }
                written.push(JSON.parse(line) as Record<string, unknown>)
              })
            }
            if (key === 'pluggyWebhookEventRep') {
              return {
                reclaimExpiredLeases: async () => 0,
                claimNextPending: async () =>
                  eventsOrder.includes('release') ? undefined : { event: event(1), leaseToken: LEASE },
                markSucceeded: async () => true,
                releaseToPending: async () => {
                  eventsOrder.push('release')
                  return releaseReturns
                },
              }
            }
            if (key === 'pluggyItemIngestionLeaseRep') {
              return {
                tryAcquire: async () => 1,
                renew: async () => true,
                isHeld: async () => false,
                release: async () => true,
              }
            }
            if (key === 'pluggyCredentialItemRep') {
              return { findByItemId: async () => ({ itemId: ITEM_ID, inactiveAt: undefined }) }
            }
            if (key === 'syncPluggyPositionInteractor') {
              return { execute: async () => ({ error: new ApplicationError('PLUGGY_ITEMS_UPSTREAM_ERROR') }) }
            }
            return { execute: async () => ({ data: {} }) }
          },
        }),
      }) as unknown as AppContainerInstance

    releaseReturns = false
    await drainPluggyWebhookEvents(makeContainer(), 'WEBHOOK')

    expect(eventsOrder.lastIndexOf('log:error')).toBeLessThan(eventsOrder.indexOf('release'))
    const errorEntries = written.filter((entry) => entry.level === 'error')
    expect(errorEntries[0]).toMatchObject({
      message: 'Sincronização de posição falhou',
      extra: {
        error: {
          name: 'ApplicationError',
          errorType: 'PLUGGY_ITEMS_UPSTREAM_ERROR',
        },
      },
    })
    expect(errorEntries[1]).toMatchObject({
      message: 'Ingestão terminou com falha parcial',
      extra: {
        positionOk: false,
        historyOk: true,
        error: {
          name: 'ApplicationError',
          errorType: 'PLUGGY_ITEM_INGESTION_PARTIAL_FAILURE',
          message: 'PLUGGY_ITEM_INGESTION_PARTIAL_FAILURE',
          details: { itemId: ITEM_ID, positionOk: false, historyOk: true },
        },
      },
    })
    expect(written.some((entry) => entry.level === 'warn')).toBe(true)

    eventsOrder.length = 0
    written.length = 0
    releaseReturns = true
    loggerThrows = true
    await expect(drainPluggyWebhookEvents(makeContainer(), 'WEBHOOK')).resolves.toBe(0)
    expect(eventsOrder).toContain('release')
  })

  it('falha parcial não chama releaseToPending duas vezes quando releaseToPending rejeita', async () => {
    const releaseSpy = vi.fn(async () => {
      throw new Error('erro ao devolver fila')
    })
    const { container } = buildContainer([event(1)], {
      position: { error: new ApplicationError('PLUGGY_ITEMS_UPSTREAM_ERROR') },
    })
    const origCreateScope = container.createScope.bind(container)
    const wrappedContainer = {
      createScope: () => {
        const s = origCreateScope()
        return {
          ...s,
          resolve: (key: string) => {
            if (key === 'pluggyWebhookEventRep') {
              const rep = s.resolve(key as never) as Record<string, unknown>
              return { ...rep, releaseToPending: releaseSpy }
            }
            return s.resolve(key as never)
          },
        }
      },
    } as unknown as AppContainerInstance

    await expect(drainPluggyWebhookEvents(wrappedContainer, 'WEBHOOK')).rejects.toThrow('erro ao devolver fila')
    expect(releaseSpy).toHaveBeenCalledTimes(1)
  })

  it('handleFailure loga exceção original antes de releaseToPending mesmo se releaseToPending rejeitar, e emite warn se false', async () => {
    const written: Record<string, unknown>[] = []
    let releaseMode: 'false' | 'reject' = 'false'

    const makeContainer = () =>
      ({
        createScope: () => ({
          register: () => {},
          resolve: (key: string) => {
            if (key === 'logger') {
              return createLogger((_level, line) => {
                written.push(JSON.parse(line) as Record<string, unknown>)
              })
            }
            if (key === 'pluggyWebhookEventRep') {
              return {
                reclaimExpiredLeases: async () => 0,
                claimNextPending: async () => ({ event: event(1, 'item/deleted'), leaseToken: LEASE }),
                markSucceeded: async () => true,
                releaseToPending: async () => {
                  if (releaseMode === 'reject') {
                    throw new Error('banco indisponível no release')
                  }
                  return false
                },
              }
            }
            if (key === 'pluggyCredentialItemRep') {
              return {
                markInactive: async () => {
                  throw new Error('erro original no terminal')
                },
              }
            }
            throw new Error(`unexpected key ${key}`)
          },
        }),
      }) as unknown as AppContainerInstance

    await drainPluggyWebhookEvents(makeContainer(), 'WEBHOOK')
    expect(written.find((entry) => entry.level === 'error')).toMatchObject({
      message: 'Falha ao marcar item terminal',
      extra: {
        errorType: 'PLUGGY_WEBHOOK_PROCESSING_FAILED',
        error: {
          name: 'Error',
          message: 'erro original no terminal',
          stack: expect.stringContaining('erro original no terminal'),
        },
      },
    })
    expect(written.some((entry) => entry.level === 'warn')).toBe(true)

    written.length = 0
    releaseMode = 'reject'
    await expect(drainPluggyWebhookEvents(makeContainer(), 'WEBHOOK')).rejects.toThrow('banco indisponível no release')
    expect(written.find((entry) => entry.level === 'error')).toMatchObject({
      message: 'Falha ao marcar item terminal',
      extra: {
        error: {
          message: 'erro original no terminal',
        },
      },
    })
  })
})
