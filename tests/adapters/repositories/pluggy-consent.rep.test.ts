import { randomUUID } from 'node:crypto'
import { Transaction } from 'sequelize'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { definePluggyConsentModel } from '../../../src/infra/db/models/pluggy-consent-model.js'
import { PluggyConsentRep } from '../../../src/adapters/repositories/pluggy-consent.rep.js'
import type { AppContainer } from '../../../src/infra/bootstrap/register.js'
import { createDatabaseConnection } from '../../../src/infra/db/database.js'
import { testDatabaseConfig } from '../../support/test-database-config.js'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

// Requer MySQL alcançável, mesma infraestrutura do teste de contrato — ver aquele arquivo.
describe('PluggyConsentRep.save', () => {
  const sequelize = createDatabaseConnection(testDatabaseConfig())
  const model = definePluggyConsentModel(sequelize)
  const repository = new PluggyConsentRep({
    db: { models: { pluggyConsent: model } },
    getTransaction: () => null,
  } as unknown as AppContainer)
  const itemIdsToCleanup: string[] = []

  afterEach(async () => {
    let itemId: string | undefined
    while ((itemId = itemIdsToCleanup.pop()) !== undefined) {
      await model.destroy({ where: { item_id: itemId } })
    }
  })

  afterAll(async () => {
    await sequelize.close()
  })

  it('duas chamadas para o mesmo itemId atualizam a mesma linha, nunca criam uma segunda', async () => {
    const itemId = randomUUID()
    itemIdsToCleanup.push(itemId)

    await repository.save({
      itemId,
      consentId: 'consent-1',
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: undefined,
      revokedAt: undefined,
      products: undefined,
      openFinancePermissionsGranted: undefined,
    })
    await repository.save({
      itemId,
      consentId: 'consent-2',
      grantedAt: new Date('2026-02-01T00:00:00.000Z'),
      expiresAt: undefined,
      revokedAt: new Date('2026-02-15T00:00:00.000Z'),
      products: undefined,
      openFinancePermissionsGranted: undefined,
    })

    const rows = await model.findAll({ where: { item_id: itemId } })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.get('consent_id')).toBe('consent-2')
    expect(rows[0]?.get('revoked_at')).toEqual(new Date('2026-02-15T00:00:00.000Z'))
  })

  it('dois itens distintos compartilham o mesmo consentId com estados independentes', async () => {
    const firstItemId = randomUUID()
    const secondItemId = randomUUID()
    const sharedConsentId = randomUUID()
    itemIdsToCleanup.push(firstItemId, secondItemId)

    const firstExpiresAt = new Date('2027-01-01T00:00:00.000Z')
    const secondRevokedAt = new Date('2026-12-01T00:00:00.000Z')

    await repository.save({
      itemId: firstItemId,
      consentId: sharedConsentId,
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: firstExpiresAt,
      revokedAt: undefined,
      products: ['ACCOUNTS'],
      openFinancePermissionsGranted: ['ACCOUNTS_READ'],
    })

    await repository.save({
      itemId: secondItemId,
      consentId: sharedConsentId,
      grantedAt: new Date('2026-02-01T00:00:00.000Z'),
      expiresAt: undefined,
      revokedAt: secondRevokedAt,
      products: ['INVESTMENTS'],
      openFinancePermissionsGranted: ['INVESTMENTS_READ'],
    })

    const firstSaved = await repository.findByItemId(firstItemId)
    const secondSaved = await repository.findByItemId(secondItemId)

    expect(firstSaved?.getConsentId()).toBe(sharedConsentId)
    expect(firstSaved?.getExpiresAt()).toEqual(firstExpiresAt)
    expect(firstSaved?.getRevokedAt()).toBeUndefined()
    expect(firstSaved?.getProducts()).toEqual(['ACCOUNTS'])

    expect(secondSaved?.getConsentId()).toBe(sharedConsentId)
    expect(secondSaved?.getExpiresAt()).toBeUndefined()
    expect(secondSaved?.getRevokedAt()).toEqual(secondRevokedAt)
    expect(secondSaved?.getProducts()).toEqual(['INVESTMENTS'])
  })

  it('atualiza item existente para um consentId já usado por outro item sem conflito', async () => {
    const firstItemId = randomUUID()
    const secondItemId = randomUUID()
    const sharedConsentId = randomUUID()
    itemIdsToCleanup.push(firstItemId, secondItemId)

    await repository.save({
      itemId: firstItemId,
      consentId: sharedConsentId,
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: undefined,
      revokedAt: undefined,
      products: undefined,
      openFinancePermissionsGranted: undefined,
    })

    await repository.save({
      itemId: secondItemId,
      consentId: randomUUID(),
      grantedAt: new Date('2026-01-02T00:00:00.000Z'),
      expiresAt: undefined,
      revokedAt: undefined,
      products: undefined,
      openFinancePermissionsGranted: undefined,
    })

    await repository.save({
      itemId: secondItemId,
      consentId: sharedConsentId,
      grantedAt: new Date('2026-03-01T00:00:00.000Z'),
      expiresAt: new Date('2027-03-01T00:00:00.000Z'),
      revokedAt: undefined,
      products: ['INVESTMENTS'],
      openFinancePermissionsGranted: undefined,
    })

    expect(await model.count({ where: { item_id: firstItemId } })).toBe(1)
    expect(await model.count({ where: { item_id: secondItemId } })).toBe(1)
    const updatedSecond = await repository.findByItemId(secondItemId)
    expect(updatedSecond?.getConsentId()).toBe(sharedConsentId)
    expect(updatedSecond?.getGrantedAt()).toEqual(new Date('2026-03-01T00:00:00.000Z'))
  })

  it('converge sem erro na corrida de criação concorrente do mesmo itemId em READ COMMITTED', async () => {
    const itemId = randomUUID()
    itemIdsToCleanup.push(itemId)

    const seq1 = createDatabaseConnection(testDatabaseConfig())
    const seq2 = createDatabaseConnection(testDatabaseConfig())
    let tx1: Transaction | undefined
    let tx2: Transaction | undefined

    try {
      const m1 = definePluggyConsentModel(seq1)
      const m2 = definePluggyConsentModel(seq2)

      tx1 = await seq1.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
      tx2 = await seq2.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })

      const repo1 = new PluggyConsentRep({
        db: { models: { pluggyConsent: m1 } },
        getTransaction: () => tx1 ?? null,
      } as unknown as AppContainer)
      const repo2 = new PluggyConsentRep({
        db: { models: { pluggyConsent: m2 } },
        getTransaction: () => tx2 ?? null,
      } as unknown as AppContainer)

      let findCount = 0
      const bothSawMissing = deferred()
      const tx1Inserted = deferred()
      const tx2ReachedCreate = deferred()
      const abortBarriers = (err: unknown) => {
        bothSawMissing.reject(err)
        tx1Inserted.reject(err)
        tx2ReachedCreate.reject(err)
      }
      const origFindOne1 = m1.findOne.bind(m1)
      const origFindOne2 = m2.findOne.bind(m2)
      const origCreate1 = m1.create.bind(m1)
      const origCreate2 = m2.create.bind(m2)

      m1.findOne = (async (...args: Parameters<typeof m1.findOne>) => {
        const res = await origFindOne1(...args)
        expect(res).toBeNull()
        findCount += 1
        if (findCount === 2) {
          bothSawMissing.resolve()
        }
        return res
      }) as typeof m1.findOne

      let m2FirstFind = true
      m2.findOne = (async (...args: Parameters<typeof m2.findOne>) => {
        const res = await origFindOne2(...args)
        if (m2FirstFind) {
          m2FirstFind = false
          expect(res).toBeNull()
          findCount += 1
          if (findCount === 2) {
            bothSawMissing.resolve()
          }
        }
        return res
      }) as typeof m2.findOne

      m1.create = (async (...args: Parameters<typeof m1.create>) => {
        await bothSawMissing.promise
        const created = await origCreate1(...args)
        tx1Inserted.resolve()
        return created
      }) as typeof m1.create

      m2.create = (async (...args: Parameters<typeof m2.create>) => {
        await tx1Inserted.promise
        tx2ReachedCreate.resolve()
        return origCreate2(...args)
      }) as typeof m2.create

      const save1 = repo1.save({
        itemId,
        consentId: 'consent-tx1',
        grantedAt: new Date('2026-01-01T00:00:00.000Z'),
        expiresAt: undefined,
        revokedAt: undefined,
        products: undefined,
        openFinancePermissionsGranted: undefined,
      })
      save1.catch(abortBarriers)

      const save2 = repo2.save({
        itemId,
        consentId: 'consent-tx2',
        grantedAt: new Date('2026-01-02T00:00:00.000Z'),
        expiresAt: undefined,
        revokedAt: undefined,
        products: ['INVESTMENTS'],
        openFinancePermissionsGranted: ['INVESTMENTS_READ'],
      })
      save2.catch(abortBarriers)

      try {
        await save1
        await Promise.race([tx2ReachedCreate.promise, save2])

        await tx1.commit()
        tx1 = undefined

        await save2
        await tx2.commit()
        tx2 = undefined
      } catch (err) {
        abortBarriers(err)
        await Promise.allSettled([save1, save2])
        throw err
      }

      const rows = await model.findAll({ where: { item_id: itemId } })
      expect(rows).toHaveLength(1)
      expect(rows[0]?.get('consent_id')).toBe('consent-tx2')
      expect(rows[0]?.get('products')).toEqual(['INVESTMENTS'])
    } finally {
      if (tx1) await tx1.rollback().catch(() => {})
      if (tx2) await tx2.rollback().catch(() => {})
      await Promise.all([seq1.close(), seq2.close()])
    }
  })

  it('corrida de renovação vs. revogação sobrescreve revoked_at = NULL via Model.update preservando id e created_at', async () => {
    const itemId = randomUUID()
    itemIdsToCleanup.push(itemId)

    await repository.save({
      itemId,
      consentId: 'consent-v1',
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      revokedAt: undefined,
      products: ['ACCOUNTS'],
      openFinancePermissionsGranted: ['ACCOUNTS_READ'],
    })

    const initialRow = await model.findOne({ where: { item_id: itemId } })
    expect(initialRow).not.toBeNull()
    const initialId = initialRow?.get('id')
    const initialCreatedAt = initialRow?.get('created_at')

    const seqRenewal = createDatabaseConnection(testDatabaseConfig())
    const seqRevoke = createDatabaseConnection(testDatabaseConfig())
    let txRenewal: Transaction | undefined
    let txRevoke: Transaction | undefined

    try {
      const mRenewal = definePluggyConsentModel(seqRenewal)
      const mRevoke = definePluggyConsentModel(seqRevoke)

      txRenewal = await seqRenewal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
      txRevoke = await seqRevoke.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })

      const renewalRepo = new PluggyConsentRep({
        db: { models: { pluggyConsent: mRenewal } },
        getTransaction: () => txRenewal ?? null,
      } as unknown as AppContainer)
      const revokeRepo = new PluggyConsentRep({
        db: { models: { pluggyConsent: mRevoke } },
        getTransaction: () => txRevoke ?? null,
      } as unknown as AppContainer)

      const renewalReadActiveState = deferred()
      const revocationCommitted = deferred()

      const origFindOrCreate = mRenewal.findOrCreate.bind(mRenewal)

      mRenewal.findOrCreate = (async (...args: Parameters<typeof mRenewal.findOrCreate>) => {
        const result = await origFindOrCreate(...args)
        const [row, created] = result
        expect(created).toBe(false)
        expect(row.get('revoked_at')).toBeNull()
        renewalReadActiveState.resolve()
        await revocationCommitted.promise
        return result
      }) as typeof mRenewal.findOrCreate

      const renewalPromise = renewalRepo.save({
        itemId,
        consentId: 'consent-v2',
        grantedAt: new Date('2026-02-01T00:00:00.000Z'),
        expiresAt: new Date('2027-02-01T00:00:00.000Z'),
        revokedAt: undefined,
        products: ['ACCOUNTS', 'INVESTMENTS'],
        openFinancePermissionsGranted: ['ACCOUNTS_READ', 'INVESTMENTS_READ'],
      })
      renewalPromise.catch((err) => {
        renewalReadActiveState.reject(err)
      })

      try {
        await renewalReadActiveState.promise

        try {
          await revokeRepo.save({
            itemId,
            consentId: 'consent-v1',
            grantedAt: new Date('2026-01-01T00:00:00.000Z'),
            expiresAt: new Date('2027-01-01T00:00:00.000Z'),
            revokedAt: new Date('2026-01-15T00:00:00.000Z'),
            products: ['ACCOUNTS'],
            openFinancePermissionsGranted: ['ACCOUNTS_READ'],
          })
          await txRevoke.commit()
          txRevoke = undefined
          revocationCommitted.resolve()
        } catch (err) {
          revocationCommitted.reject(err)
          throw err
        }

        await renewalPromise
        await txRenewal.commit()
        txRenewal = undefined
      } catch (err) {
        renewalReadActiveState.reject(err)
        revocationCommitted.reject(err)
        await renewalPromise.catch(() => {})
        throw err
      }

      const rows = await model.findAll({ where: { item_id: itemId } })
      expect(rows).toHaveLength(1)
      expect(rows[0]?.get('id')).toBe(initialId)
      expect(rows[0]?.get('created_at')).toEqual(initialCreatedAt)
      expect(rows[0]?.get('consent_id')).toBe('consent-v2')
      expect(rows[0]?.get('revoked_at')).toBeNull()
    } finally {
      if (txRenewal) await txRenewal.rollback().catch(() => {})
      if (txRevoke) await txRevoke.rollback().catch(() => {})
      await Promise.all([seqRenewal.close(), seqRevoke.close()])
    }
  })

  // Change pluggy-complete-data-capture, spec pluggy-consent: escopo autorizado.
  it('salva e recupera products e openFinancePermissionsGranted', async () => {
    const itemId = randomUUID()
    itemIdsToCleanup.push(itemId)

    await repository.save({
      itemId,
      consentId: randomUUID(),
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: undefined,
      revokedAt: undefined,
      products: ['ACCOUNTS', 'INVESTMENTS'],
      openFinancePermissionsGranted: ['ACCOUNTS_READ', 'INVESTMENTS_READ'],
    })

    const row = await model.findOne({ where: { item_id: itemId } })
    expect(row?.get('products')).toEqual(['ACCOUNTS', 'INVESTMENTS'])
    expect(row?.get('open_finance_permissions_granted')).toEqual(['ACCOUNTS_READ', 'INVESTMENTS_READ'])
  })
})
