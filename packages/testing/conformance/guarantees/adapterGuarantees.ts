/**
 * The guarantee scenarios every built-in adapter must pass, written against the adapter's public API only.
 *
 * A driver (one per database) wires the real adapter objects to a database migrated with the shipped migrations: the
 * persistence provider and its repositories, the audit and outbox sinks, the idempotency store and the cache generation
 * mechanism. The scenarios below never issue SQL to write: every write goes through those objects. The driver's raw
 * SQL is read-only observation over an independent connection (what is actually committed) plus `tamper`, which stands
 * in for another writer touching a row behind the adapter's back.
 *
 * Every guarantee has an adversarial scenario, not just a happy path: a stale version, a write outside the authorized
 * tenant or predicate, a failure after every participant has written, a duplicate reservation race.
 */
import { expect } from "vitest"
import { OptimisticConcurrencyError, Predicate, encodeExecutionScopeId, type PredicateNode } from "@xonava/core/domain"
import type { AuditRecord, IdempotencyAcquireResult, IdempotencyCommitItem, IdempotencyCompletion, IdempotencyRequest, OutboxRecord } from "@xonava/core/events"
import {
  auditCommand, cacheGenerationCommand, createTenantScopedPersistenceProvider, idempotencyCommitCommand, insertCommand, outboxCommand, supportsInteractiveTransactions, supportsSavepoints, supportsSemanticAtomicBatch, updateCommand,
  type AtomicBatchCommand, type PersistenceProvider, type SavepointProvider, type VersionedEntityDescriptor,
} from "@xonava/core/persistence"
import type { SequenceStore } from "@xonava/core/sequence"
import type { TemporalHistoryStore } from "@xonava/core/temporal"
import { registerPredicatePushdownScenarios, type PredicatePushdownDriver } from "./predicatePushdown.js"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { EvidenceAdapterBuild, ObservedMigrations, TestRegistrar } from "../../src/conformance/guaranteeEvidence.js"
import { readShippedMigrations } from "../../integration/shared/frameworkSchemaShape.js"

/** The business entity every scenario writes: tenant-scoped and versioned, with a status the authorization predicate reads. */
export interface GuaranteeRecord { id: string; tenantId: string; name: string; status: string; version: number }
export const guaranteeRecordEntity: VersionedEntityDescriptor<GuaranteeRecord> = {
  name: "GuaranteeRecord",
  primaryKey: "id",
  tenantField: "tenantId",
  versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, status: { type: "string" }, version: { type: "number" } },
}

export const TENANT_A = "tenant-a"
export const TENANT_B = "tenant-b"
export const RECEIPT_SCOPE = `tenant:${TENANT_A}`

/** The codes a refused stale or unauthorized versioned write may carry: an interactive write fails its version check, a D1 batch aborts on its row-count assertion. */
const STALE = "OPTIMISTIC_CONCURRENCY_FAILED|CONFLICT"

export type Mechanism = "interactive-transaction" | "atomic-batch"

/** How a driver represents a cache generation advance that must commit with the mutation. */
export type InvalidationRoute =
  /** The generation row is written inside the same transaction or batch (PostgreSQL transaction, D1 batch item). */
  | "in-unit"
  /** The invalidation obligation is committed in the idempotency receipt; a claim-fenced finalizer advances the generation after commit. */
  | "receipt-obligation"

/** Everything one atomic unit writes. Each field is one participant; the unit commits them together or not at all. */
export interface AtomicWork {
  insert?: { id: string; tenantId: string; name: string }
  /** An optimistic, tenant-scoped update. `requireStatus` adds an authorization fact to the same conditional statement. */
  update?: { id: string; tenantId: string; expectedVersion: number; name: string; requireStatus?: string }
  audit?: { id: string; resourceId: string }
  outbox?: { id: string; key: string; n?: number }
  receipt?: IdempotencyCommitItem
  /** A cache tag whose generation must advance exactly when the unit commits. */
  invalidate?: string
  /**
   * Fails the unit after every participant above has written: "constraint" with a real unique violation raised by the
   * adapter's own insert path (any mechanism), "throw" with an application error (interactive transactions only).
   */
  fail?: "constraint" | "throw"
  /** Interactive transactions only: runs after every participant has written and before commit, to look from outside. */
  beforeCommit?: () => Promise<void>
}

export interface ObservedReceipt { scope: string; key: string; status: string; pendingInvalidations: boolean }
export interface Observed {
  records: Record<string, { tenantId: string; name: string; status: string; version: number }>
  audit: string[]
  outbox: string[]
  receipts: ObservedReceipt[]
  generations: Record<string, number>
}

export interface GuaranteeDriver {
  readonly label: string
  readonly mechanism: Mechanism
  readonly invalidationRoute: InvalidationRoute
  /** Whether the idempotency receipt can carry invalidation obligations that `settleInvalidations` finalizes (PostgreSQL, MySQL). */
  readonly receiptObligations: boolean
  /** The adapter's provider over the migrated database. Writes go through its repositories. */
  readonly provider: PersistenceProvider
  /** The adapter's idempotency store. */
  readonly idempotency: {
    acquire(request: IdempotencyRequest): Promise<IdempotencyAcquireResult<unknown>>
    complete(completion: IdempotencyCompletion<unknown>): Promise<void>
  }
  /**
   * The adapter's temporal history and sequence stores over the shipped framework tables. When present, the scenarios also prove the
   * `temporal.*` and `sequence.*` checks, which the release check requires of every built-in adapter.
   */
  readonly stores?: {
    readonly temporal: TemporalHistoryStore
    readonly sequence: SequenceStore
    /** Whether a refused append surfaces as the framework's ConflictError (PostgreSQL, MySQL) or as the engine's own constraint error (D1's triggers). */
    readonly conflictErrors: boolean
    /** Removes every temporal and sequence row (and only those). */
    reset(): Promise<void>
  }
  /** Removes every row the scenarios wrote (and only those). */
  reset(): Promise<void>
  /** Runs the work as one unit through the adapter's own atomic mechanism. Rejects when the unit does not commit. */
  atomically(work: AtomicWork): Promise<void>
  /** What is committed, read through an independent connection. */
  observe(): Promise<Observed>
  /** Another writer changing a row behind the adapter (a raw statement on an independent connection). */
  tamper(change: { id: string; set: { status?: string; bumpVersion?: boolean } }): Promise<void>
  /** The business table the predicate pushdown scenarios load and query through the adapter's repository. */
  readonly pushdown?: PredicatePushdownDriver
  /** Receipt-obligation route only: claims, advances and acknowledges every pending invalidation, as the finalizer does. */
  settleInvalidations(owner: string): Promise<string[]>
}

const actor = { id: "guarantee-actor", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const platformScope = { kind: "platform", platformKey: "guarantees" } as const

export const auditRecordFor = (id: string, resourceId: string, tenantId: string): AuditRecord => ({
  id, occurredAt: new Date(), action: "guarantee.update", resourceType: "GuaranteeRecord", resourceId, actor, tenantId, oldValue: null, newValue: { resourceId },
} as AuditRecord)

export const outboxRecordFor = (id: string, key: string, n = 1): OutboxRecord => ({
  id, type: "guarantee.updated", version: 1, scope: platformScope, scopeId: encodeExecutionScopeId(platformScope), tenantId: null, aggregateType: "GuaranteeRecord", aggregateId: id,
  payload: { n }, idempotencyKey: key, occurredAt: new Date(), provenance: { v: 1, marker: "guarantee" },
} as unknown as OutboxRecord)

export interface GuaranteeTestPlan {
  /** Test names that exercise each guarantee, for the evidence's per-guarantee citation. */
  coverage: Record<string, string[]>
  /** Every registered test name. */
  tests: string[]
}

/**
 * Registers the scenarios through `it` (the evidence tracker's wrapper) and returns which tests exercise which guarantee.
 * The set depends on the mechanism: interactive transactions add the isolation and throw-rollback scenarios, atomic
 * batches add the batch-position scenarios.
 */
export function registerGuaranteeScenarios(it: TestRegistrar, driver: GuaranteeDriver): GuaranteeTestPlan {
  const tests: string[] = []
  const coverage: Record<string, string[]> = {}
  const interactive = driver.mechanism === "interactive-transaction"
  const unitGuarantee = interactive ? "transaction.interactive" : "transaction.atomicBatch"
  const test = (name: string, guarantees: readonly string[], body: () => Promise<void>, timeoutMs?: number): void => {
    tests.push(name)
    for (const guarantee of guarantees) (coverage[guarantee] ??= []).push(name)
    it(name, async () => { await driver.reset(); await body() }, timeoutMs)
  }

  const repository = () => driver.provider.repository(guaranteeRecordEntity)
  const tenantRepository = (tenantId: string) => createTenantScopedPersistenceProvider(driver.provider, tenantId).repository(guaranteeRecordEntity)
  const seed = async (id: string, tenantId = TENANT_A, name = "seed") => { await repository().insert({ id, tenantId, name, status: "open", version: 1 }) }
  const reserve = async (key: string, fingerprint = "fp") => {
    const acquired = await driver.idempotency.acquire({ scope: RECEIPT_SCOPE, key, fingerprint })
    expect(acquired).toMatchObject({ outcome: "acquired" })
    return (acquired as { token: string }).token
  }
  const receiptFor = (key: string, token: string, extra: Partial<IdempotencyCommitItem> = {}): IdempotencyCommitItem => ({ scope: RECEIPT_SCOPE, key, fingerprint: "fp", token, ...extra })
  const receiptOf = (observed: Observed, key: string) => observed.receipts.find(receipt => receipt.key === key)
  const everything = (id: string, key: string, token: string, extra: Partial<AtomicWork> = {}): AtomicWork => ({
    update: { id, tenantId: TENANT_A, expectedVersion: 1, name: "updated" },
    audit: { id: `audit-${key}`, resourceId: id },
    outbox: { id: `outbox-${key}`, key: `event-${key}` },
    receipt: receiptFor(key, token, driver.invalidationRoute === "receipt-obligation" ? { invalidations: [`tag-${key}`] } : {}),
    invalidate: `tag-${key}`,
    ...extra,
  })

  /** The promise must reject with a framework error whose code is one of `codes`; a TypeError or a bad configuration does not count as a refusal. */
  const refused = async (promise: Promise<unknown>, ...codes: string[]): Promise<void> => {
    const error = await promise.then(() => undefined, (caught: unknown) => caught ?? new Error("rejected with nothing"))
    if (process.env.XONAVA_DEBUG_REFUSALS) console.log(`refusal ${(error as { code?: string })?.code} ${(error as Error)?.constructor?.name}: ${(error as Error)?.message}`)
    expect(error, "the operation must be refused").toBeDefined()
    expect((error as { code?: unknown }).code, String((error as Error)?.message)).toEqual(expect.stringMatching(new RegExp(`^(${codes.join("|")})$`)))
  }

  // ---- the unit of work: transaction.interactive / transaction.atomicBatch -----------------------------------------------

  test("commits the record, audit, outbox, receipt and cache generation together", [unitGuarantee, "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt", "cacheGeneration.atomic"], async () => {
    await seed("r1")
    const token = await reserve("k1")
    await driver.atomically(everything("r1", "k1", token))
    await driver.settleInvalidations("finalizer-1")
    const observed = await driver.observe()
    expect(observed.records.r1).toMatchObject({ name: "updated", version: 2 })
    expect(observed.audit).toEqual(["audit-k1"])
    expect(observed.outbox).toEqual(["outbox-k1"])
    expect(receiptOf(observed, "k1")).toMatchObject({ status: "business-committed" })
    expect(observed.generations["tag-k1"]).toBe(1)
  })

  test("rolls back the record, audit, outbox, receipt and cache generation when a later participant fails", [unitGuarantee, "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt", "cacheGeneration.atomic", "persistence.conditionalVersionedMutation"], async () => {
    await seed("r1")
    await seed("clash")
    const token = await reserve("k1")
    const before = await driver.observe()
    // The failing participant is a unique violation on a row that already exists, raised by the adapter's insert path.
    await refused(driver.atomically(everything("r1", "k1", token, { insert: { id: "clash", tenantId: TENANT_A, name: "again" }, fail: "constraint" })), "CONFLICT")
    await driver.settleInvalidations("finalizer-1")
    const after = await driver.observe()
    expect(after).toEqual(before)
    expect(after.records.r1).toMatchObject({ name: "seed", version: 1 })
    expect(after.audit).toEqual([])
    expect(after.outbox).toEqual([])
    expect(receiptOf(after, "k1")).toMatchObject({ status: "in-progress", pendingInvalidations: false })
    expect(after.generations["tag-k1"]).toBeUndefined()
  })

  if (interactive) {
    test("rolls back every participant when the work throws after all of them have written", [unitGuarantee, "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt", "cacheGeneration.atomic"], async () => {
      await seed("r1")
      const token = await reserve("k1")
      const before = await driver.observe()
      await refused(driver.atomically(everything("r1", "k1", token, { fail: "throw" })), "PERSISTENCE_ERROR")
      await driver.settleInvalidations("finalizer-1")
      expect(await driver.observe()).toEqual(before)
    })

    test("keeps every uncommitted write invisible to other connections until the transaction commits", [unitGuarantee, "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt"], async () => {
      await seed("r1")
      const token = await reserve("k1")
      const before = await driver.observe()
      let during: Observed | undefined
      await driver.atomically(everything("r1", "k1", token, { beforeCommit: async () => { during = await driver.observe() } }))
      expect(during).toEqual(before)
      const after = await driver.observe()
      expect(after.records.r1).toMatchObject({ name: "updated", version: 2 })
      expect(after.audit).toEqual(["audit-k1"])
      expect(after.outbox).toEqual(["outbox-k1"])
    })
    const transactional = () => { if (!supportsInteractiveTransactions(driver.provider)) throw new Error("the provider has no interactive transactions"); return driver.provider }
    const savepointBody = async (work: (scoped: PersistenceProvider, savepoint: SavepointProvider["runInSavepoint"]) => Promise<void>): Promise<void> => {
      await transactional().runInTransaction(async scoped => {
        if (!supportsSavepoints(scoped)) throw new Error("the in-transaction provider does not offer savepoints")
        await work(scoped, scoped.runInSavepoint.bind(scoped))
      })
    }
    const insertRecord = (scoped: PersistenceProvider, id: string) => scoped.repository(guaranteeRecordEntity).insert({ id, tenantId: TENANT_A, name: "sp", status: "open", version: 1 })

    test("drops a failed savepoint's writes and keeps the transaction's earlier and later writes", ["transaction.savepoint"], async () => {
      await savepointBody(async (scoped, savepoint) => {
        await insertRecord(scoped, "sp-before")
        await expect(savepoint(async inner => { await insertRecord(inner, "sp-dropped"); throw new Error("step failed") })).rejects.toThrow("step failed")
        await insertRecord(scoped, "sp-after")
      })
      expect(Object.keys((await driver.observe()).records).sort()).toEqual(["sp-after", "sp-before"])
    })

    test("joins a released savepoint's writes to the transaction and rolls them back with it", ["transaction.savepoint"], async () => {
      await savepointBody(async (scoped, savepoint) => { await savepoint(async inner => { await insertRecord(inner, "sp-kept") }) })
      expect(Object.keys((await driver.observe()).records)).toEqual(["sp-kept"])
      await driver.reset()
      await refused(transactional().runInTransaction(async scoped => {
        if (!supportsSavepoints(scoped)) throw new Error("no savepoints")
        await scoped.runInSavepoint(async inner => { await insertRecord(inner, "sp-released") })
        throw new Error("outer failed")
      }), "PERSISTENCE_ERROR")
      expect((await driver.observe()).records).toEqual({})
    })

    test("rolls back only the failing level of nested savepoints", ["transaction.savepoint"], async () => {
      await savepointBody(async (scoped, savepoint) => {
        await savepoint(async middle => {
          await insertRecord(middle, "sp-middle")
          if (!supportsSavepoints(middle)) throw new Error("no nested savepoints")
          await expect(middle.runInSavepoint(async inner => { await insertRecord(inner, "sp-inner"); throw new Error("inner failed") })).rejects.toThrow("inner failed")
        })
        await expect(savepoint(async middle => {
          await insertRecord(middle, "sp-doomed")
          if (!supportsSavepoints(middle)) throw new Error("no nested savepoints")
          await middle.runInSavepoint(async inner => { await insertRecord(inner, "sp-doomed-inner") })
          throw new Error("middle failed")
        })).rejects.toThrow("middle failed")
      })
      expect(Object.keys((await driver.observe()).records)).toEqual(["sp-middle"])
    })

    test("offers no savepoint on the root provider outside a transaction", ["transaction.savepoint"], async () => {
      expect(supportsSavepoints(driver.provider)).toBe(false)
    })
  } else {
    test("applies a batch as a whole whichever position the failing item takes", [unitGuarantee, "audit.atomic", "outbox.atomic"], async () => {
      await seed("r1")
      await seed("clash")
      const before = await driver.observe()
      // The failing insert is the last participant here; the stale-version case below makes the first item fail instead.
      await refused(driver.atomically({ insert: { id: "clash", tenantId: TENANT_A, name: "again" }, audit: { id: "audit-late", resourceId: "r1" }, outbox: { id: "outbox-late", key: "event-late" }, fail: "constraint" }), "CONFLICT")
      await refused(driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 99, name: "stale" }, audit: { id: "audit-first", resourceId: "r1" }, outbox: { id: "outbox-first", key: "event-first" } }), STALE)
      expect(await driver.observe()).toEqual(before)
    })
  }

  // ---- persistence.conditionalVersionedMutation ---------------------------------------------------------------------------

  test("updates a row only from the version the writer read, and advances the version by one", ["persistence.conditionalVersionedMutation"], async () => {
    await seed("r1")
    const updated = await repository().update("r1", { name: "second" }, { optimisticConcurrency: { expectedVersion: 1 } })
    expect(updated).toMatchObject({ id: "r1", name: "second", version: 2 })
    expect((await driver.observe()).records.r1).toMatchObject({ name: "second", version: 2 })
  })

  test("refuses a stale expectedVersion with OPTIMISTIC_CONCURRENCY_FAILED and writes nothing", ["persistence.conditionalVersionedMutation"], async () => {
    await seed("r1")
    await driver.tamper({ id: "r1", set: { bumpVersion: true } })
    const before = await driver.observe()
    await expect(repository().update("r1", { name: "stale" }, { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    await expect(repository().delete("r1", { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    expect(await driver.observe()).toEqual(before)
    expect(before.records.r1).toMatchObject({ name: "seed", version: 2 })
  })

  test("lets exactly one of many concurrent writers holding the same expectedVersion win", ["persistence.conditionalVersionedMutation"], async () => {
    await seed("r1")
    const writers = 8
    const outcomes = await Promise.allSettled(Array.from({ length: writers }, (_, index) => repository().update("r1", { name: `writer-${index}` }, { optimisticConcurrency: { expectedVersion: 1 } })))
    const won = outcomes.filter(outcome => outcome.status === "fulfilled")
    const lost = outcomes.filter(outcome => outcome.status === "rejected")
    expect(won).toHaveLength(1)
    for (const outcome of lost) expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(OptimisticConcurrencyError)
    const final = (await driver.observe()).records.r1!
    expect(final.version).toBe(2)
    expect(final.name).toBe((won[0] as PromiseFulfilledResult<GuaranteeRecord>).value.name)
  })

  test("aborts the audit, outbox and receipt together with a stale versioned update", ["persistence.conditionalVersionedMutation", "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt", unitGuarantee], async () => {
    await seed("r1")
    await driver.tamper({ id: "r1", set: { bumpVersion: true } })
    const token = await reserve("k1")
    const before = await driver.observe()
    await refused(driver.atomically(everything("r1", "k1", token)), STALE)
    await driver.settleInvalidations("finalizer-1")
    expect(await driver.observe()).toEqual(before)
    expect(receiptOf(before, "k1")).toMatchObject({ status: "in-progress" })
  })

  // ---- persistence.conditionalAuthorizedMutation --------------------------------------------------------------------------

  test("writes only inside the authorized tenant and leaves another tenant's identical row alone", ["persistence.conditionalAuthorizedMutation"], async () => {
    await seed("a1", TENANT_A, "same")
    await seed("b1", TENANT_B, "same")
    const updated = await tenantRepository(TENANT_A).update("a1", { name: "changed" }, { optimisticConcurrency: { expectedVersion: 1 } })
    expect(updated).toMatchObject({ id: "a1", name: "changed", version: 2 })
    const observed = await driver.observe()
    expect(observed.records.b1).toMatchObject({ tenantId: TENANT_B, name: "same", version: 1 })
  })

  test("refuses a write aimed at another tenant's row and writes nothing", ["persistence.conditionalAuthorizedMutation"], async () => {
    await seed("b1", TENANT_B, "theirs")
    const before = await driver.observe()
    await refused(tenantRepository(TENANT_A).update("b1", { name: "stolen" }, { optimisticConcurrency: { expectedVersion: 1 } }), STALE, "NOT_FOUND")
    expect(await tenantRepository(TENANT_A).findById("b1")).toBeNull()
    expect(await driver.observe()).toEqual(before)
  })

  test("refuses, atomically with its audit, outbox and receipt, a unit whose write targets another tenant", ["persistence.conditionalAuthorizedMutation", "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt", unitGuarantee], async () => {
    await seed("b1", TENANT_B, "theirs")
    const token = await reserve("k1")
    const before = await driver.observe()
    await refused(driver.atomically(everything("b1", "k1", token)), STALE, "NOT_FOUND")
    await driver.settleInvalidations("finalizer-1")
    expect(await driver.observe()).toEqual(before)
    expect(before.records.b1).toMatchObject({ tenantId: TENANT_B, name: "theirs", version: 1 })
  })

  test("evaluates the authorization predicate in the write statement: a fact changed after the authorizing read refuses the write", ["persistence.conditionalAuthorizedMutation"], async () => {
    await seed("r1")
    const authorizing = await tenantRepository(TENANT_A).findById("r1")
    expect(authorizing).toMatchObject({ status: "open", version: 1 })
    // Another writer closes the row without touching its version, so only the predicate in the write statement can notice.
    await driver.tamper({ id: "r1", set: { status: "closed" } })
    const before = await driver.observe()
    const open: PredicateNode = Predicate.and(Predicate.eq("id", "r1"), Predicate.eq("status", "open"))
    const scoped = tenantRepository(TENANT_A)
    expect(scoped.updateOneWhere).toBeTypeOf("function")
    await expect(scoped.updateOneWhere!(open, { name: "authorized-by-stale-read" }, { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    expect(await driver.observe()).toEqual(before)
    expect(before.records.r1).toMatchObject({ status: "closed", name: "seed", version: 1 })
  })

  test("refuses a unit whose authorization fact changed before it ran, with every participant rolled back", ["persistence.conditionalAuthorizedMutation", unitGuarantee, "audit.atomic", "outbox.atomic"], async () => {
    await seed("r1")
    await driver.tamper({ id: "r1", set: { status: "closed" } })
    const before = await driver.observe()
    await refused(driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "late", requireStatus: "open" }, audit: { id: "audit-late", resourceId: "r1" }, outbox: { id: "outbox-late", key: "event-late" } }), STALE)
    expect(await driver.observe()).toEqual(before)
  })

  // ---- idempotency.atomicCommitReceipt ------------------------------------------------------------------------------------

  test("reserves a key exactly once under concurrent acquires", ["idempotency.atomicCommitReceipt"], async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => driver.idempotency.acquire({ scope: RECEIPT_SCOPE, key: "race", fingerprint: "fp" })))
    expect(results.filter(result => result.outcome === "acquired")).toHaveLength(1)
    expect(results.filter(result => result.outcome === "in-progress")).toHaveLength(7)
    expect((await driver.observe()).receipts.filter(receipt => receipt.key === "race")).toHaveLength(1)
  })

  test("commits one receipt when two units race with the same reservation, and rolls the loser back entirely", ["idempotency.atomicCommitReceipt", unitGuarantee, "audit.atomic", "outbox.atomic"], async () => {
    await seed("r1")
    await seed("r2")
    const token = await reserve("k1")
    const first = everything("r1", "k1", token, { update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "first" } })
    const second = everything("r2", "k1b", token, { receipt: receiptFor("k1", token), update: { id: "r2", tenantId: TENANT_A, expectedVersion: 1, name: "second" } })
    const outcomes = await Promise.allSettled([driver.atomically(first), driver.atomically(second)])
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1)
    const winner = outcomes[0]!.status === "fulfilled" ? "r1" : "r2"
    const loser = winner === "r1" ? "r2" : "r1"
    const observed = await driver.observe()
    expect(observed.records[winner]).toMatchObject({ name: winner === "r1" ? "first" : "second", version: 2 })
    expect(observed.records[loser]).toMatchObject({ name: "seed", version: 1 })
    expect(observed.audit).toHaveLength(1)
    expect(observed.outbox).toHaveLength(1)
    expect(observed.receipts.filter(receipt => receipt.key === "k1" && receipt.status === "business-committed")).toHaveLength(1)
  })

  test("refuses a second commit against a receipt that is already committed, without applying its mutation", ["idempotency.atomicCommitReceipt", unitGuarantee], async () => {
    await seed("r1")
    const token = await reserve("k1")
    await driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "once" }, receipt: receiptFor("k1", token) })
    const committed = await driver.observe()
    // The reservation is committed: a second unit presenting the same token must not apply its mutation again.
    await refused(driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 2, name: "twice" }, receipt: receiptFor("k1", token) }), "CONFLICT")
    expect(await driver.observe()).toEqual(committed)
    expect(committed.records.r1).toMatchObject({ name: "once", version: 2 })
  })

  test("replays the completed result for the same key and conflicts for a different fingerprint", ["idempotency.atomicCommitReceipt"], async () => {
    await seed("r1")
    const token = await reserve("k1")
    await driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "once" }, receipt: receiptFor("k1", token) })
    expect(await driver.idempotency.acquire({ scope: RECEIPT_SCOPE, key: "k1", fingerprint: "fp" })).toMatchObject({ outcome: "business-committed" })
    await driver.idempotency.complete({ scope: RECEIPT_SCOPE, key: "k1", fingerprint: "fp", token, result: { id: "r1", version: 2 } })
    expect(await driver.idempotency.acquire({ scope: RECEIPT_SCOPE, key: "k1", fingerprint: "fp" })).toEqual({ outcome: "replay", result: { id: "r1", version: 2 } })
    expect(await driver.idempotency.acquire({ scope: RECEIPT_SCOPE, key: "k1", fingerprint: "different" })).toMatchObject({ outcome: "conflict" })
    expect((await driver.observe()).receipts.filter(receipt => receipt.key === "k1")).toHaveLength(1)
  })

  // ---- audit.atomic and outbox.atomic -------------------------------------------------------------------------------------

  test("commits the audit record and the outbox event with the business write, and neither without it", ["audit.atomic", "outbox.atomic", unitGuarantee], async () => {
    await seed("r1")
    await driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "audited" }, audit: { id: "audit-1", resourceId: "r1" }, outbox: { id: "outbox-1", key: "event-1", n: 1 } })
    const committed = await driver.observe()
    expect(committed.records.r1).toMatchObject({ name: "audited", version: 2 })
    expect(committed.audit).toEqual(["audit-1"])
    expect(committed.outbox).toEqual(["outbox-1"])
    // A second unit audits and publishes, then its business write loses: neither side effect survives.
    await refused(driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "lost" }, audit: { id: "audit-2", resourceId: "r1" }, outbox: { id: "outbox-2", key: "event-2" } }), STALE)
    expect(await driver.observe()).toEqual(committed)
  })

  test("keeps an outbox event once per idempotency key and refuses the same key for a different event", ["outbox.atomic"], async () => {
    await seed("r1")
    await driver.atomically({ outbox: { id: "outbox-1", key: "event-1", n: 1 } })
    await driver.atomically({ outbox: { id: "outbox-1", key: "event-1", n: 1 } })
    expect((await driver.observe()).outbox).toEqual(["outbox-1"])
    await refused(driver.atomically({ outbox: { id: "outbox-2", key: "event-1", n: 2 }, audit: { id: "audit-2", resourceId: "r1" } }), "CONFLICT")
    const observed = await driver.observe()
    expect(observed.outbox).toEqual(["outbox-1"])
    expect(observed.audit).toEqual([])
  })

  // ---- cacheGeneration.atomic ---------------------------------------------------------------------------------------------

  test("advances a cache generation once per committed mutation and never for a rolled-back one", ["cacheGeneration.atomic"], async () => {
    await seed("r1")
    await seed("r2")
    await seed("clash")
    const first = await reserve("k1")
    const second = await reserve("k2")
    const route = driver.invalidationRoute === "receipt-obligation" ? { invalidations: ["shared"] } : {}
    await driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "one" }, receipt: receiptFor("k1", first, route), invalidate: "shared" })
    // The second unit's valid update, receipt and generation advance all run; its last participant then fails.
    await refused(driver.atomically({ update: { id: "r2", tenantId: TENANT_A, expectedVersion: 1, name: "two" }, receipt: receiptFor("k2", second, route), invalidate: "shared", insert: { id: "clash", tenantId: TENANT_A, name: "again" }, fail: "constraint" }), "CONFLICT")
    await driver.settleInvalidations("finalizer-1")
    const observed = await driver.observe()
    expect(observed.generations.shared).toBe(1)
    expect(observed.records.r2).toMatchObject({ name: "seed", version: 1 })
  })

  test("loses no generation advance when mutations invalidating the same tag commit concurrently", ["cacheGeneration.atomic"], async () => {
    const writers = 6
    for (let index = 0; index < writers; index++) await seed(`r${index}`)
    const tokens = await Promise.all(Array.from({ length: writers }, (_, index) => reserve(`k${index}`)))
    const outcomes = await Promise.allSettled(tokens.map((token, index) => driver.atomically({
      update: { id: `r${index}`, tenantId: TENANT_A, expectedVersion: 1, name: `w${index}` },
      receipt: receiptFor(`k${index}`, token, driver.invalidationRoute === "receipt-obligation" ? { invalidations: ["hot"] } : {}),
      invalidate: "hot",
    })))
    const committed = outcomes.filter(outcome => outcome.status === "fulfilled").length
    expect(committed).toBe(writers)
    await driver.settleInvalidations("finalizer-1")
    await driver.settleInvalidations("finalizer-2")
    expect((await driver.observe()).generations.hot).toBe(writers)
  })

  if (driver.receiptObligations) {
    test("commits the invalidation obligation with the mutation and lets exactly one finalizer advance the generation", ["cacheGeneration.atomic", "idempotency.atomicCommitReceipt"], async () => {
      await seed("r1")
      const token = await reserve("k1")
      await driver.atomically({ update: { id: "r1", tenantId: TENANT_A, expectedVersion: 1, name: "one" }, receipt: receiptFor("k1", token, { invalidations: ["tag-a", "tag-b"] }) })
      const pending = await driver.observe()
      expect(receiptOf(pending, "k1")).toMatchObject({ status: "business-committed", pendingInvalidations: true })
      expect(pending.generations).toEqual({})
      const claims = await Promise.all([driver.settleInvalidations("finalizer-1"), driver.settleInvalidations("finalizer-2")])
      expect(claims.flat().sort()).toEqual(["tag-a", "tag-b"])
      const settled = await driver.observe()
      expect(settled.generations).toEqual({ "tag-a": 1, "tag-b": 1 })
      expect(receiptOf(settled, "k1")).toMatchObject({ pendingInvalidations: false })
      expect(await driver.settleInvalidations("finalizer-3")).toEqual([])
      expect((await driver.observe()).generations).toEqual({ "tag-a": 1, "tag-b": 1 })
    })

    test("settles the obligations of concurrent units on one tag exactly once each, and a rolled-back unit commits none", ["cacheGeneration.atomic", "idempotency.atomicCommitReceipt", unitGuarantee], async () => {
      const writers = 6
      for (let index = 0; index < writers; index++) await seed(`o${index}`)
      await seed("clash")
      const tokens = await Promise.all(Array.from({ length: writers }, (_, index) => reserve(`ob${index}`)))
      const badToken = await reserve("ob-bad")
      const outcomes = await Promise.allSettled(tokens.map((token, index) => driver.atomically({
        update: { id: `o${index}`, tenantId: TENANT_A, expectedVersion: 1, name: `w${index}` },
        receipt: receiptFor(`ob${index}`, token, { invalidations: ["obligation-hot"] }),
      })))
      expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(writers)
      // The unit's valid update and its obligation both run; its last participant fails, so neither commits.
      await refused(driver.atomically({
        update: { id: "o0", tenantId: TENANT_A, expectedVersion: 2, name: "discarded" },
        receipt: receiptFor("ob-bad", badToken, { invalidations: ["obligation-bad"] }),
        insert: { id: "clash", tenantId: TENANT_A, name: "again" },
        fail: "constraint",
      }), "CONFLICT")
      const claims = await Promise.all([driver.settleInvalidations("finalizer-1"), driver.settleInvalidations("finalizer-2")])
      expect(claims.flat()).toEqual(Array.from({ length: writers }, () => "obligation-hot"))
      const settled = await driver.observe()
      expect(settled.generations).toEqual({ "obligation-hot": writers })
      expect(receiptOf(settled, "ob-bad")).toMatchObject({ status: "in-progress", pendingInvalidations: false })
      expect(await driver.settleInvalidations("finalizer-3")).toEqual([])
      expect((await driver.observe()).generations).toEqual({ "obligation-hot": writers })
    })
  }

  // ---- batch.semanticAtomic ---------------------------------------------------------------------------------------------------

  registerSemanticBatchChecks(test, driver, { seed, reserve, receiptFor, receiptOf, refused })

  // ---- temporal.* and sequence.* checks --------------------------------------------------------------------------------------

  if (driver.stores) registerStoreChecks(test, driver.stores)

  // ---- predicate.pushdownEquivalence ----------------------------------------------------------------------------------------

  if (driver.pushdown) registerPredicatePushdownScenarios({ test: (name, body, timeoutMs) => test(name, ["predicate.pushdownEquivalence"], body, timeoutMs) }, driver.pushdown)

  return { coverage, tests }
}

/** The check ids the store scenarios prove; the release check requires every one of them in each built-in adapter's evidence. */
export const STORE_CHECK_IDS = ["temporal.atomicAppend", "temporal.monotonicRevision", "sequence.atomicGapless", "batch.semanticAtomic"] as const

/** The business entity as a semantic command names it: plain data the adapter checks against its own registration. */
const guaranteeRecordRef = {
  name: "GuaranteeRecord", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "name", "status", "version"],
} as const

/**
 * The semantic atomic batch (`executeSemanticAtomicBatch`), driven through the adapter's own provider: every command kind in
 * one unit commits together, a conditional write that matches no row rolls the whole unit back wherever it sits, a lost
 * idempotency reservation fails the unit, and a tenant-scoped provider can neither write another tenant's row nor smuggle
 * another tenant's records in.
 */
function registerSemanticBatchChecks(
  test: (name: string, guarantees: readonly string[], body: () => Promise<void>, timeoutMs?: number) => void,
  driver: GuaranteeDriver,
  helpers: {
    seed(id: string, tenantId?: string, name?: string): Promise<void>
    reserve(key: string, fingerprint?: string): Promise<string>
    receiptFor(key: string, token: string, extra?: Partial<IdempotencyCommitItem>): IdempotencyCommitItem
    receiptOf(observed: Observed, key: string): ObservedReceipt | undefined
    refused(promise: Promise<unknown>, ...codes: string[]): Promise<void>
  },
): void {
  const check = ["batch.semanticAtomic"] as const
  const { seed, reserve, receiptFor, receiptOf, refused } = helpers
  const batch = (commands: readonly AtomicBatchCommand[]) => {
    expect(supportsSemanticAtomicBatch(driver.provider), `${driver.label} must offer the semantic atomic batch`).toBe(true)
    return (driver.provider as unknown as { executeSemanticAtomicBatch(items: readonly AtomicBatchCommand[]): Promise<unknown> }).executeSemanticAtomicBatch(commands)
  }
  const everything = (id: string, key: string, token: string, tag: string): AtomicBatchCommand[] => [
    insertCommand({ entity: guaranteeRecordRef, values: { id: `new-${key}`, tenantId: TENANT_A, name: "inserted", status: "open", version: 1 } }),
    updateCommand({ entity: guaranteeRecordRef, id, expectedVersion: 1, values: { name: "updated" } }),
    auditCommand(auditRecordFor(`audit-${key}`, id, TENANT_A)),
    outboxCommand(outboxRecordFor(`outbox-${key}`, `event-${key}`)),
    idempotencyCommitCommand(receiptFor(key, token)),
    cacheGenerationCommand(tag),
  ]

  test("semantic batch: commits writes, audit, outbox, receipt and cache generation together", check, async () => {
    await seed("r1")
    const token = await reserve("sk1")
    await batch(everything("r1", "sk1", token, "tag-sk1"))
    const observed = await driver.observe()
    expect(observed.records.r1).toMatchObject({ name: "updated", version: 2 })
    expect(observed.records["new-sk1"]).toMatchObject({ tenantId: TENANT_A, name: "inserted", version: 1 })
    expect(observed.audit).toEqual(["audit-sk1"])
    expect(observed.outbox).toEqual(["outbox-sk1"])
    expect(receiptOf(observed, "sk1")).toMatchObject({ status: "business-committed" })
    expect(observed.generations["tag-sk1"]).toBe(1)
  })

  test("semantic batch: a conditional write that matches no row rolls every participant back, whichever position it takes", check, async () => {
    await seed("r1")
    const token = await reserve("sk1")
    const before = await driver.observe()
    const miss = updateCommand({ entity: guaranteeRecordRef, id: "r1", expectedVersion: 99, values: { name: "stale" } })
    const unit = everything("r1", "sk1", token, "tag-sk1")
    await refused(batch([...unit, miss]), "CONFLICT", STALE)
    expect(await driver.observe()).toEqual(before)
    await refused(batch([miss, ...unit]), "CONFLICT", STALE)
    const after = await driver.observe()
    expect(after).toEqual(before)
    expect(receiptOf(after, "sk1")).toMatchObject({ status: "in-progress" })
    expect(after.generations["tag-sk1"]).toBeUndefined()
  })

  test("semantic batch: a version that moved after the read, or a row another writer closed, fails the unit", check, async () => {
    await seed("r1")
    await driver.tamper({ id: "r1", set: { bumpVersion: true } })
    const before = await driver.observe()
    await refused(batch([updateCommand({ entity: guaranteeRecordRef, id: "r1", expectedVersion: 1, values: { name: "stale" } }), auditCommand(auditRecordFor("audit-late", "r1", TENANT_A))]), "CONFLICT", STALE)
    await driver.tamper({ id: "r1", set: { status: "closed" } })
    const closed = await driver.observe()
    await refused(batch([auditCommand(auditRecordFor("audit-closed", "r1", TENANT_A)), updateCommand({ entity: guaranteeRecordRef, id: "r1", condition: Predicate.eq("status", "open"), values: { name: "authorized-by-stale-read" } })]), "CONFLICT", STALE)
    expect(await driver.observe()).toEqual(closed)
    expect(before.records.r1).toMatchObject({ version: 2 })
    expect(closed.audit).toEqual([])
  })

  test("semantic batch: an idempotency reservation that was lost fails the unit and writes nothing", check, async () => {
    await seed("r1")
    await reserve("sk1")
    const before = await driver.observe()
    await refused(batch(everything("r1", "sk1", "someone-elses-token", "tag-sk1")), "CONFLICT")
    expect(await driver.observe()).toEqual(before)
  })

  test("semantic batch: a tenant-scoped provider cannot write another tenant's row or records, and writes nothing", check, async () => {
    await seed("a1", TENANT_A, "mine")
    await seed("b1", TENANT_B, "theirs")
    const scoped = createTenantScopedPersistenceProvider(driver.provider, TENANT_A) as unknown as { executeSemanticAtomicBatch(items: readonly AtomicBatchCommand[]): Promise<unknown> }
    expect(supportsSemanticAtomicBatch(scoped as never)).toBe(true)
    const before = await driver.observe()
    // The row of another tenant is not matched by the tenant predicate the wrapper adds, so the unit fails in the database.
    await refused(scoped.executeSemanticAtomicBatch([updateCommand({ entity: guaranteeRecordRef, id: "a1", values: { name: "first" } }), updateCommand({ entity: guaranteeRecordRef, id: "b1", values: { name: "stolen" } })]), "CONFLICT", STALE)
    expect(await driver.observe()).toEqual(before)
    // A command for another tenant is refused before anything is executed.
    await refused(scoped.executeSemanticAtomicBatch([updateCommand({ entity: guaranteeRecordRef, id: "a1", values: { name: "first" } }), insertCommand({ entity: guaranteeRecordRef, values: { id: "x1", tenantId: TENANT_B, name: "x", status: "open" } })]), "CONFIGURATION_ERROR")
    await refused(scoped.executeSemanticAtomicBatch([auditCommand(auditRecordFor("audit-b", "a1", TENANT_B))]), "CONFIGURATION_ERROR")
    expect(await driver.observe()).toEqual(before)
    await scoped.executeSemanticAtomicBatch([updateCommand({ entity: guaranteeRecordRef, id: "a1", expectedVersion: 1, values: { name: "changed" } }), insertCommand({ entity: guaranteeRecordRef, values: { id: "x2", name: "mine-too", status: "open" } })])
    const after = await driver.observe()
    expect(after.records.a1).toMatchObject({ name: "changed", version: 2 })
    expect(after.records.x2).toMatchObject({ tenantId: TENANT_A, name: "mine-too" })
    expect(after.records.b1).toMatchObject({ tenantId: TENANT_B, name: "theirs", version: 1 })
  })
}

/**
 * The temporal history and sequence stores, driven through their public interfaces on the shipped tables, with adversarial
 * concurrency: racing allocations, racing creates, and appends the lifecycle or the clock must refuse. Each scenario is
 * cited as evidence for the check it proves.
 */
function registerStoreChecks(
  test: (name: string, guarantees: readonly string[], body: () => Promise<void>, timeoutMs?: number) => void,
  stores: NonNullable<GuaranteeDriver["stores"]>,
): void {
  const scopeId = encodeExecutionScopeId(platformScope)
  const otherScopeId = encodeExecutionScopeId({ kind: "platform", platformKey: "guarantees-other" })
  const at = new Date("2026-03-01T12:00:00.000Z")
  const resource = (entityId: string) => ({ scopeId, entityType: "GuaranteeRecord", entityId })
  // A refused append must reject and leave nothing behind; the ConflictError class is required where the adapter maps it.
  const refused = async (append: Promise<unknown>) => { if (stores.conflictErrors) await expect(append).rejects.toMatchObject({ code: "CONFLICT" }); else await expect(append).rejects.toThrow() }
  const history = async (entityId: string) => (await stores.temporal.revisions(resource(entityId), { afterRevision: 0, asOf: new Date("2027-01-01T00:00:00.000Z"), limit: 100 })).items

  test("sequence: concurrent allocations are gapless and unique per scope, name and period", ["sequence.atomicGapless"], async () => {
    await stores.reset()
    const racers = 40
    const values = await Promise.all(Array.from({ length: racers }, () => stores.sequence.next(scopeId, "invoice", "2026")))
    expect([...values].sort((a, b) => a - b)).toEqual(Array.from({ length: racers }, (_, index) => index + 1))
    // Another period, name or scope is its own counter, and the first one carries on from where it stopped.
    expect(await stores.sequence.next(scopeId, "invoice", "2027")).toBe(1)
    expect(await stores.sequence.next(scopeId, "receipt", "2026")).toBe(1)
    expect(await stores.sequence.next(otherScopeId, "invoice", "2026")).toBe(1)
    expect(await stores.sequence.next(scopeId, "invoice", "2026")).toBe(racers + 1)
  }, 60_000)

  test("temporal: racing creates of one entity commit exactly one revision", ["temporal.atomicAppend"], async () => {
    await stores.reset()
    const racers = 8
    const outcomes = await Promise.allSettled(Array.from({ length: racers }, (_, index) => stores.temporal.append({ ...resource("race-create"), occurredAt: at, kind: "created", state: { racer: index } })))
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1)
    for (const outcome of outcomes) if (outcome.status === "rejected") { if (stores.conflictErrors) expect(outcome.reason).toMatchObject({ code: "CONFLICT" }); else expect(outcome.reason).toBeInstanceOf(Error) }
    const winner = (outcomes.find(outcome => outcome.status === "fulfilled") as PromiseFulfilledResult<{ revision: number; state: unknown }>).value
    const committed = await history("race-create")
    expect(committed).toHaveLength(1)
    expect(committed[0]).toMatchObject({ revision: 1, kind: "created", state: winner.state })
  }, 60_000)

  test("temporal: appends the lifecycle or the clock refuse leave no revision behind", ["temporal.atomicAppend"], async () => {
    await stores.reset()
    // An update, a delete or a restore of an entity that was never created.
    for (const kind of ["updated", "deleted", "restored"] as const) {
      await refused(stores.temporal.append({ ...resource("never-created"), occurredAt: at, kind, state: kind === "deleted" ? null : { n: 1 } }))
    }
    expect(await history("never-created")).toEqual([])
    await stores.temporal.append({ ...resource("lifecycle"), occurredAt: at, kind: "created", state: { n: 1 } })
    // A second create, a restore of a live entity, and a revision dated before the head.
    await refused(stores.temporal.append({ ...resource("lifecycle"), occurredAt: at, kind: "created", state: { n: 2 } }))
    await refused(stores.temporal.append({ ...resource("lifecycle"), occurredAt: at, kind: "restored", state: { n: 2 } }))
    await refused(stores.temporal.append({ ...resource("lifecycle"), occurredAt: new Date(at.getTime() - 1), kind: "updated", state: { n: 2 } }))
    expect((await history("lifecycle")).map(revision => [revision.revision, revision.kind, revision.state])).toEqual([[1, "created", { n: 1 }]])
    // The refused appends did not move the head: the next accepted revision is 2, not 5.
    expect(await stores.temporal.append({ ...resource("lifecycle"), occurredAt: at, kind: "updated", state: { n: 3 } })).toMatchObject({ revision: 2 })
  }, 60_000)

  test("temporal: concurrent appends are numbered strictly monotonically with no gaps", ["temporal.monotonicRevision"], async () => {
    await stores.reset()
    await stores.temporal.append({ ...resource("race-update"), occurredAt: at, kind: "created", state: { n: 0 } })
    const racers = 12
    const appended = await Promise.all(Array.from({ length: racers }, (_, index) => stores.temporal.append({ ...resource("race-update"), occurredAt: at, kind: "updated", state: { n: index + 1 } })))
    expect(appended.map(revision => revision.revision).sort((a, b) => a - b)).toEqual(Array.from({ length: racers }, (_, index) => index + 2))
    const committed = await history("race-update")
    expect(committed.map(revision => revision.revision)).toEqual(Array.from({ length: racers + 1 }, (_, index) => index + 1))
    // Each revision keeps the state of the append that was given its number.
    for (const revision of appended) expect(committed.find(item => item.revision === revision.revision)?.state).toEqual(revision.state)
    expect(await stores.temporal.append({ ...resource("race-update"), occurredAt: at, kind: "deleted", state: null })).toMatchObject({ revision: racers + 2 })
    expect(await stores.temporal.append({ ...resource("race-update"), occurredAt: at, kind: "restored", state: { n: 99 } })).toMatchObject({ revision: racers + 3 })
    // Another entity numbers from one on its own.
    expect(await stores.temporal.append({ ...resource("other-entity"), occurredAt: at, kind: "created", state: {} })).toMatchObject({ revision: 1 })
  }, 60_000)
}

/**
 * The migrations the database reports as applied, checked against the shipped files. `ledgerIds` is what the suite read
 * from the framework's own bookkeeping table after applying the shipped migrations; the adapter's schema-version check
 * (`assertAppliedByAdapter`) must also have accepted the database. The result is recorded in the evidence as observed.
 */
export async function observeAppliedMigrations(args: { database: "postgres" | "mysql" | "d1"; source: string; ledgerIds: readonly string[]; adapterAccepts: () => Promise<void> }): Promise<ObservedMigrations> {
  const shipped = (await readShippedMigrations(args.database)).map(file => file.name).sort()
  // The table also records each domain under its own name; the evidence lists the files.
  const applied = args.ledgerIds.filter(id => id.includes("/")).sort()
  expect(applied, `${args.source} must record exactly the shipped migrations`).toEqual(shipped)
  await args.adapterAccepts()
  return { source: args.source, state: "required-and-applied", schemaVersion: applied[applied.length - 1]!, migrationIds: applied }
}

/** The adapter build that was imported and run, as its generated build module reports it (dist/<adapter>/buildId.js). */
export async function loadAdapterBuild(directory: "drizzle-pg" | "drizzle-mysql" | "drizzle-d1"): Promise<EvidenceAdapterBuild> {
  const path = resolve(dirname(fileURLToPath(import.meta.url)), "../../../adapters/dist", directory, "buildId.js")
  const build = await import(pathToFileURL(path).href) as { ADAPTER_PACKAGE_NAME: string; ADAPTER_BUILD_ID: string }
  return { packageName: build.ADAPTER_PACKAGE_NAME, adapterBuildId: build.ADAPTER_BUILD_ID }
}

/**
 * Guards that the suite ran the built adapter (dist/) that the certificate's build id covers, not the TypeScript sources:
 * `vitest.conformance.config.ts` aliases the adapter entry points to dist and sets this variable.
 */
export function assertRunsBuiltAdapter(): void {
  if (process.env.XONAVA_CONFORMANCE_ADAPTERS !== "dist") throw new Error("conformance suites must run through vitest.conformance.config.ts so that they exercise the built adapter in dist/")
}
