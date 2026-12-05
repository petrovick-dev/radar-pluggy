import { describe, expect, it } from 'vitest'
import { PluggyWebhookEvent, WEBHOOK_EVENT_STATES } from '../../src/entities/pluggy-webhook-event.js'
import { ApplicationError } from '../../src/shared/application-error.js'

function validProps() {
  return { eventId: 'evt-1', itemId: 'item-1', event: 'item/updated' }
}

describe('PluggyWebhookEvent.create', () => {
  it('evento novo entra PENDING com zero tentativas e sem resumo de erro', () => {
    const event = PluggyWebhookEvent.create(validProps())

    expect(event.getState()).toBe('PENDING')
    expect(event.getAttempts()).toBe(0)
    expect(event.getErrorSummary()).toBeUndefined()
  })

  it.each([
    ['eventId', 'PLUGGY_WEBHOOK_EVENT_ID_MISSING'],
    ['itemId', 'PLUGGY_WEBHOOK_EVENT_ITEM_ID_MISSING'],
    ['event', 'PLUGGY_WEBHOOK_EVENT_TYPE_MISSING'],
  ])('campo obrigatório %s ausente recusa nomeando o campo', (campo, errorType) => {
    expect(() => PluggyWebhookEvent.create({ ...validProps(), [campo]: '' })).toThrowError(
      expect.objectContaining({ errorType }),
    )
  })

  it.each(['eventId', 'itemId', 'event'])('campo obrigatório %s só com espaço é ausente, não valor', (campo) => {
    expect(() => PluggyWebhookEvent.create({ ...validProps(), [campo]: '   ' })).toThrowError(ApplicationError)
  })

  it('campo inesperado em runtime recusa nomeando o campo', () => {
    expect(() =>
      PluggyWebhookEvent.create({ ...validProps(), state: 'SUCCEEDED' } as unknown as ReturnType<typeof validProps>),
    ).toThrowError(expect.objectContaining({ errorType: 'PLUGGY_WEBHOOK_EVENT_UNEXPECTED_FIELD' }))
  })

  it('evento recém-criado não tem id: requireId recusa em vez de inventar', () => {
    expect(() => PluggyWebhookEvent.create(validProps()).requireId()).toThrowError(
      expect.objectContaining({ errorType: 'PLUGGY_WEBHOOK_EVENT_ID_NOT_PERSISTED' }),
    )
  })
})

describe('PluggyWebhookEvent.reconstitute', () => {
  function reconstituteProps(state: string) {
    return { id: 7, eventId: 'evt-1', itemId: 'item-1', event: 'item/updated', state, attempts: 2 }
  }

  it.each([...WEBHOOK_EVENT_STATES])('aceita o estado documentado %s', (state) => {
    expect(PluggyWebhookEvent.reconstitute(reconstituteProps(state)).getState()).toBe(state)
  })

  it('estado fora do conjunto documentado recusa nomeando o estado e o evento', () => {
    // Linha gravada por uma versão futura (ou corrompida) não vira estado válido em silêncio: um
    // `FAILED` lido como se fosse trabalhável faria o worker girar num evento que ninguém conclui.
    expect(() => PluggyWebhookEvent.reconstitute(reconstituteProps('FAILED'))).toThrowError(
      expect.objectContaining({
        errorType: 'PLUGGY_WEBHOOK_EVENT_STATE_UNKNOWN',
        details: { state: 'FAILED', eventId: 'evt-1' },
      }),
    )
  })

  it('preserva tentativas e resumo de erro da linha persistida', () => {
    const event = PluggyWebhookEvent.reconstitute({
      ...reconstituteProps('PENDING'),
      errorSummary: 'PLUGGY_ITEMS_TIMEOUT',
    })

    expect(event.getAttempts()).toBe(2)
    expect(event.getErrorSummary()).toBe('PLUGGY_ITEMS_TIMEOUT')
    expect(event.requireId()).toBe(7)
  })
})

// A regra que governa o laço de drenagem: a categoria de cada evento é decisão da entidade, não um
// `if` no worker (arquitetura-camadas, 2.3.1.1; design.md D28).
describe('PluggyWebhookEvent.categorize', () => {
  function eventOfType(event: string): PluggyWebhookEvent {
    return PluggyWebhookEvent.create({ eventId: 'evt-1', itemId: 'item-1', event })
  }

  it.each(['item/created', 'item/updated'])('%s é FULL_INGESTION', (event) => {
    expect(eventOfType(event).categorize()).toBe('FULL_INGESTION')
  })

  it.each(['item/error', 'item/waiting_user_input', 'item/waiting_user_action', 'item/login_succeeded'])(
    '%s é OBSERVATION_REFRESH',
    (event) => {
      expect(eventOfType(event).categorize()).toBe('OBSERVATION_REFRESH')
    },
  )

  it('item/deleted é TERMINAL', () => {
    expect(eventOfType('item/deleted').categorize()).toBe('TERMINAL')
  })

  it.each(['connector/status_updated', 'payment_intent/created'])('%s é IGNORED', (event) => {
    expect(eventOfType(event).categorize()).toBe('IGNORED')
  })

  it('nome parecido não conta: prefixo ou sufixo não é o evento documentado', () => {
    // Casamento por igualdade, nunca por `startsWith`/`includes`: um evento novo chamado
    // `item/updated_partially` não pode entrar por semelhança de nome.
    expect(eventOfType('item/updated_partially').categorize()).toBe('IGNORED')
    expect(eventOfType('xitem/updated').categorize()).toBe('IGNORED')
    expect(eventOfType('ITEM/UPDATED').categorize()).toBe('IGNORED')
  })
})

// Revisão do PR #14: um `item/updated`/`item/error` atrasado que só chega depois do `item/deleted`
// já ter marcado o vínculo inativo nunca reativa o Item — a decisão é da entidade, não do worker.
describe('PluggyWebhookEvent.isMootGivenItemInactive', () => {
  function eventOfType(event: string): PluggyWebhookEvent {
    return PluggyWebhookEvent.create({ eventId: 'evt-1', itemId: 'item-1', event })
  }

  it.each(['item/created', 'item/updated', 'item/error', 'item/waiting_user_input'])(
    '%s com item já inativo é moot',
    (event) => {
      expect(eventOfType(event).isMootGivenItemInactive(new Date('2026-08-01T00:00:00.000Z'))).toBe(true)
    },
  )

  it.each(['item/created', 'item/updated', 'item/error', 'item/waiting_user_input'])(
    '%s com item ainda ativo (inactiveAt undefined) nunca é moot',
    (event) => {
      expect(eventOfType(event).isMootGivenItemInactive(undefined)).toBe(false)
    },
  )

  it('item/deleted (TERMINAL) nunca é moot — quem marca inativo é ele mesmo', () => {
    expect(eventOfType('item/deleted').isMootGivenItemInactive(new Date('2026-08-01T00:00:00.000Z'))).toBe(false)
  })

  it('evento IGNORED nunca é moot — não faz sentido a pergunta', () => {
    expect(eventOfType('connector/status_updated').isMootGivenItemInactive(new Date('2026-08-01T00:00:00.000Z'))).toBe(false)
  })
})

describe('PluggyWebhookEvent.isItemlessIgnoredEvent', () => {
  it('reconhece connector/status_updated como único evento ignorado documentado sem itemId', () => {
    expect(PluggyWebhookEvent.isItemlessIgnoredEvent('connector/status_updated')).toBe(true)
    expect(PluggyWebhookEvent.isItemlessIgnoredEvent('item/updated')).toBe(false)
    expect(PluggyWebhookEvent.isItemlessIgnoredEvent('evento/desconhecido')).toBe(false)
    expect(PluggyWebhookEvent.isItemlessIgnoredEvent('')).toBe(false)
  })
})
