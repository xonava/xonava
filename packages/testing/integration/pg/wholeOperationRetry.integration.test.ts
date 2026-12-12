import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { runOperation, type StandardMutationOperationDefinition } from "@xonava/core/operation"
import type { UnversionedEntityDescriptor } from "@xonava/core/persistence"
import { pgCertificationUrl } from "./database.js"
import { mapNestedOutboxRecord } from "../shared/nestedDurableEffects.js"
import { assertDeadlockRetried, assertEffectTypingUnderDeadlockRetry, assertDeadlockSurfacesWithoutRetry, createBarrier, effectFor, environmentFor, type RetryRow, type WholeOperationRetryHarness } from "../shared/wholeOperationRetry.js"
import { allowUnrestricted } from "../shared/allowUnrestricted.js"
import { assertDeadlockInsideSavepoint } from "../shared/savepoints.js"

const items = pgTable("whole_retry_items", { id: text("id").primaryKey(), amount: integer("amount").notNull() })
const outbox = pgTable("whole_retry_outbox", {
  id: text("id").primaryKey(), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(),
  eventFingerprint: text("event_fingerprint").notNull(), eventType: text("event_type").notNull(), eventVersion: integer("event_version").notNull(),
  aggregateType: text("aggregate_type").notNull(), aggregateId: text("aggregate_id").notNull(), payload: jsonb("payload").notNull(), occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
})
const entity: UnversionedEntityDescriptor<RetryRow> = { name: "retryItem", primaryKey: "id", fields: { id: { type: "string" }, amount: { type: "integer" } } }

describe("PostgreSQL whole-operation retry", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
  const registry = { get: (name: string) => name === "retryItem" ? { table: items, columnMap: { id: items.id, amount: items.amount } } : undefined }
  const harness: WholeOperationRetryHarness = {
    persistence: createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never }),
    outboxSinkFactory: createDrizzleOutboxSinkFactory(outbox, mapNestedOutboxRecord),
    entity,
    rows: async () => Object.fromEntries((await pool.query<{ id: string; amount: number }>("SELECT id, amount FROM whole_retry_items")).rows.map((row) => [row.id, row.amount])),
    outboxCount: async (aggregateId) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM whole_retry_outbox WHERE aggregate_id = $1", [aggregateId])).rows[0]!.n),
  }

  beforeAll(async () => {
    await pool.query("DROP TABLE IF EXISTS whole_retry_items, whole_retry_outbox")
    await pool.query("CREATE TABLE whole_retry_items (id text PRIMARY KEY, amount int NOT NULL)")
    await pool.query("CREATE TABLE whole_retry_outbox (id text PRIMARY KEY, tenant_id text, idempotency_scope text NOT NULL, idempotency_key text NOT NULL, event_fingerprint text NOT NULL, event_type text NOT NULL, event_version integer NOT NULL, aggregate_type text NOT NULL, aggregate_id text NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL, UNIQUE (idempotency_scope, idempotency_key))")
  })
  beforeEach(async () => {
    await pool.query("DELETE FROM whole_retry_items; DELETE FROM whole_retry_outbox")
    await pool.query("INSERT INTO whole_retry_items VALUES ('a', 0), ('b', 0)")
  })
  afterAll(async () => {
    await pool.query("DROP TABLE IF EXISTS whole_retry_items, whole_retry_outbox").catch(() => undefined)
    await pool.end()
  })

  it("without retry a real deadlock surfaces to one of the callers", async () => {
    await assertDeadlockSurfacesWithoutRetry(harness, `pg-control-${Date.now()}`)
  }, 30_000)

  it("a real deadlock between two operations is retried as a whole: both succeed with one outbox record each", async () => {
    const { attempts } = await assertDeadlockRetried(harness, `pg-deadlock-${Date.now()}`, { maxAttempts: 5, on: ["deadlock", "serialization_failure"], backoff: { initialMs: 10, maxMs: 100 } })
    expect(attempts.first! + attempts.second!).toBeGreaterThanOrEqual(3)
  }, 30_000)

  it("a real deadlock inside a savepoint drops only the victim's step: PostgreSQL rolls back to the savepoint and the operation continues without a retry", async () => {
    await assertDeadlockInsideSavepoint(harness, `pg-sp-deadlock-${Date.now()}`, "step-dropped")
  }, 30_000)

  it("under a real deadlock retry a retry-safe effect runs once per attempt and a commit-only effect exactly once, after commit", async () => {
    await assertEffectTypingUnderDeadlockRetry(harness, `pg-effects-${Date.now()}`, { maxAttempts: 5, on: ["deadlock", "serialization_failure"], backoff: { initialMs: 10, maxMs: 100 } })
  }, 30_000)

  it("a serializable write-skew conflict is retried as a whole", async () => {
    const prefix = `pg-serializable-${Date.now()}`
    const barrier = createBarrier(2)
    const attempts: Record<string, number> = { first: 0, second: 0 }
    const operation = (name: "first" | "second", read: string, write: string): StandardMutationOperationDefinition<Record<string, never>, number> => ({
      key: `${prefix}-${name}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted("id", "amount"),
      atomicity: { kind: "standard", mode: "required", transactionOptions: { isolationLevel: "serializable" }, retry: { maxAttempts: 5, on: ["serialization_failure"], backoff: { initialMs: 10, maxMs: 100 } } },
      execute: async ({ operation: context }) => {
        attempts[name] = attempts[name]! + 1
        const repository = context.persistence.repository(entity)
        const seen = await repository.findById(read)
        context.addDurableEffect(effectFor(`${prefix}-${name}`))
        if (attempts[name] === 1) await barrier.wait()
        await repository.update(write, { amount: (seen?.amount ?? 0) + 1 })
        return 1
      },
    })
    await Promise.all([
      runOperation({ operation: environmentFor(harness, `${prefix}-1`), definition: operation("first", "a", "b"), input: {} }),
      runOperation({ operation: environmentFor(harness, `${prefix}-2`), definition: operation("second", "b", "a"), input: {} }),
    ])
    // Serial equivalence: the second committer saw the first's write, so the amounts are 1 and 2 in some order.
    const rows = await harness.rows()
    expect([rows.a, rows.b].sort()).toEqual([1, 2])
    expect(attempts.first! + attempts.second!).toBeGreaterThanOrEqual(3)
    expect(await harness.outboxCount(`${prefix}-first`)).toBe(1)
    expect(await harness.outboxCount(`${prefix}-second`)).toBe(1)
  }, 30_000)
})
