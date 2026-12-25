import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { createDrizzleD1IdempotencyStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, type DrizzleD1Command } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import type { AtomicBatchPlan, AtomicBatchResult } from "@xonava/core/persistence"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineConcurrentAcquireRaces, defineConcurrentFinalizerClaims, defineConcurrentOwnershipRaces, defineConcurrentPruneRaces } from "../shared/idempotencyStoreDifferentialConcurrency.js"
import { canonicalJson } from "../shared/idempotencyStoreDifferentialModel.js"
import { defineIdempotencyDifferential, defineIdempotencyPruneScenarios, defineIdempotencyRegressions, printCoverage, type IdempotencyDifferentialDriver, type IdempotencyStore, type RawIdempotencyRow } from "../shared/idempotencyStoreDifferential.js"

// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { idempotencyReceipts: idempotency, idempotencyAssertions: assertions } = createD1FrameworkSchema()
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"

type AtomicProvider = { executeAtomicBatch(plan: AtomicBatchPlan<DrizzleD1Command>): Promise<AtomicBatchResult> }

function canonicalOf(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  try { return canonicalJson(JSON.parse(raw as string)) } catch { return canonicalJson(raw) }
}

describe("D1 idempotency store differential", () => {
  let fixture: D1Fixture
  let realStore: ReturnType<typeof createDrizzleD1IdempotencyStore<unknown>>
  let provider: AtomicProvider
  // The store is created after the Miniflare database exists (beforeAll), so the driver delegates lazily.
  const store = new Proxy({} as IdempotencyStore, { get: (_target, property) => (...args: unknown[]) => ((realStore as never)[property as never] as (...a: unknown[]) => unknown)(...args) })
  const all = async (sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  const driver: IdempotencyDifferentialDriver = {
    label: "d1",
    store,
    commit: async (item) => { await provider.executeAtomicBatch({ items: [realStore.createCommitBatchItem(item) as never] }) },
    reset: async () => { await run("DELETE FROM idempotency_receipts") },
    expireLease: async (scope, key) => { await run(`UPDATE idempotency_receipts SET created_at = MIN(created_at, ${NOW_MS} - 7200000) WHERE scope = ? AND key = ?`, scope, key) },
    expireClaim: async (scope, key) => { await run(`UPDATE idempotency_receipts SET finalizer_claim_expires_at = ${NOW_MS} - 3600000 WHERE scope = ? AND key = ? AND finalizer_claim_token IS NOT NULL`, scope, key) },
    age: async (scope, key) => { await run(`UPDATE idempotency_receipts SET created_at = ${NOW_MS} - 259200000, completed_at = CASE WHEN completed_at IS NULL THEN NULL ELSE ${NOW_MS} - 259200000 END WHERE scope = ? AND key = ?`, scope, key) },
    corruptInvalidations: async (scope, key) => { await run("UPDATE idempotency_receipts SET pending_invalidations = 'not json' WHERE scope = ? AND key = ?", scope, key) },
    light: true,
    runs: 50,
    concurrencyRuns: 50,
    dump: async (): Promise<RawIdempotencyRow[]> => (await all("SELECT * FROM idempotency_receipts")).map((r) => ({
      scope: r.scope as string, key: r.key as string, fingerprint: r.fingerprint as string, token: r.token as string, status: r.status as string,
      result: canonicalOf(r.result), resourceEntity: r.resource_entity as string | null, resourceId: r.resource_id as string | null,
      resourceVersion: r.resource_version === null ? null : (JSON.parse(r.resource_version as string) as { value: number }).value,
      pendingInvalidations: canonicalOf(r.pending_invalidations), finalizerClaimOwner: r.finalizer_claim_owner as string | null,
      finalizerClaimToken: r.finalizer_claim_token as string | null, hasClaimExpiry: r.finalizer_claim_expires_at !== null, hasCompletedAt: r.completed_at !== null,
    })),
  }

  beforeAll(async () => {
    fixture = await openShippedD1Database(["idempotency"])
    const db = drizzle(fixture.db as never)
    realStore = createDrizzleD1IdempotencyStore<unknown>(db as never, idempotency) as never
    provider = createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), idempotencyTable: idempotency, idempotencyAssertionTable: assertions } as never) as unknown as AtomicProvider
  })
  afterAll(async () => { printCoverage("d1"); await fixture?.close() })

  defineIdempotencyRegressions(driver)
  defineIdempotencyDifferential(driver)
  defineConcurrentAcquireRaces(driver)
  defineConcurrentOwnershipRaces(driver)
  defineConcurrentFinalizerClaims(driver)
  defineIdempotencyPruneScenarios(driver)
  defineConcurrentPruneRaces(driver)
})
