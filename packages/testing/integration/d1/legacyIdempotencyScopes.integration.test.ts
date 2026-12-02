import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { createD1LegacyIdempotencyScopeCheck, createDrizzleD1Adapter, createDrizzleD1IdempotencyStore, createDrizzleJobStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, migrateLegacyIdempotencyScopes, type DrizzleD1Command } from "@xonava/adapters/drizzle-d1"
import type { AtomicBatchPlan, AtomicBatchResult } from "@xonava/core/persistence"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineLegacyIdempotencyScopeScenarios, type LegacyScopeDriver } from "../shared/legacyIdempotencyScopes.js"

// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { jobs, jobExecutions: execs, idempotencyReceipts, idempotencyAssertions: assertions } = createD1FrameworkSchema()

type AtomicProvider = { executeAtomicBatch(plan: AtomicBatchPlan<DrizzleD1Command>): Promise<AtomicBatchResult> }

describe("D1: legacy idempotency scope migration", () => {
  let fixture: D1Fixture
  let jobStore: ReturnType<typeof createDrizzleJobStore>
  let idempotency: ReturnType<typeof createDrizzleD1IdempotencyStore<unknown>>
  let provider: AtomicProvider
  const all = async (sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }
  const driver: LegacyScopeDriver = {
    adapter: "@xonava/adapters/drizzle-d1",
    reset: async () => { await run("DELETE FROM job_executions"); await run("DELETE FROM jobs"); await run("DELETE FROM idempotency_receipts") },
    acquire: (request) => idempotency.acquire(request),
    commit: async (item) => { await provider.executeAtomicBatch({ items: [idempotency.createCommitBatchItem(item) as never] }) },
    complete: (completion) => idempotency.complete(completion),
    enqueue: async (job) => (await jobStore.enqueue({ job: { jobType: "probe", jobVersion: 1, payload: {}, runAt: new Date("2026-01-01T00:00:00.000Z"), ...job } as never, requester: { scope: "system" } })).id,
    lookup: async (requester, key) => (await jobStore.getByIdempotencyKey({ key, requester }))?.id ?? null,
    setJobIdempotency: async (id, change) => { await run("UPDATE jobs SET idempotency_scope = ?, idempotency_key = COALESCE(?, idempotency_key) WHERE id = ?", change.scope, change.key ?? null, id) },
    receipts: async () => (await all("SELECT scope, key, fingerprint FROM idempotency_receipts")).map((row) => ({ scope: row.scope as string, key: row.key as string, fingerprint: row.fingerprint as string })),
    jobs: async () => Object.fromEntries((await all("SELECT id, idempotency_scope, idempotency_key FROM jobs")).map((row) => [row.id as string, { idempotencyScope: row.idempotency_scope as string, idempotencyKey: row.idempotency_key as string | null }])),
    migrate: (options) => migrateLegacyIdempotencyScopes(fixture.db as never, options),
    check: (datasourceKey) => createD1LegacyIdempotencyScopeCheck(fixture.db as never, { datasourceKey }),
  }

  beforeAll(async () => {
    fixture = await openShippedD1Database()
    const db = drizzle(fixture.db as never)
    jobStore = createDrizzleJobStore(createDrizzleD1Adapter(db as never).repository, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
    idempotency = createDrizzleD1IdempotencyStore<unknown>(db as never, idempotencyReceipts) as never
    provider = createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), idempotencyTable: idempotencyReceipts, idempotencyAssertionTable: assertions } as never) as unknown as AtomicProvider
  })
  afterAll(async () => { await fixture?.close() })

  defineLegacyIdempotencyScopeScenarios(driver)
})
