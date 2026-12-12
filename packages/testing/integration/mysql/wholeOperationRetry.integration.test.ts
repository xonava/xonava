import mysql from "mysql2/promise"
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { bigint, datetime, json, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { DrizzleMySqlSequenceStore, createDrizzleMySqlOutboxSinkFactory, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, mysqlSequenceSchemaSql, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { BusinessRuleError, RetryablePersistenceError, TransactionRolledBackError, encodeExecutionScopeId, type ExecutionScopeId } from "@xonava/core/domain"
import { runOperation, type StandardMutationOperationDefinition } from "@xonava/core/operation"
import { allocateSequence } from "@xonava/core/sequence"
import type { InteractiveTransactionProvider, PersistenceProvider, UnversionedEntityDescriptor } from "@xonava/core/persistence"
import { mysqlCertificationUrl } from "./database.js"
import { mapNestedOutboxRecord } from "../shared/nestedDurableEffects.js"
import { assertDeadlockInsideSavepoint } from "../shared/savepoints.js"
import { assertDeadlockRetried, assertEffectTypingUnderDeadlockRetry, assertDeadlockSurfacesWithoutRetry, environmentFor, effectFor, sleep, type RetryRow, type WholeOperationRetryHarness } from "../shared/wholeOperationRetry.js"

const items = mysqlTable("whole_retry_items", { id: varchar("id", { length: 100 }).primaryKey(), amount: bigint("amount", { mode: "number" }).notNull() })
const outbox = mysqlTable("whole_retry_outbox", {
  id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }), idempotencyScope: varchar("idempotency_scope", { length: 255 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull(), eventFingerprint: varchar("event_fingerprint", { length: 128 }).notNull(), eventType: varchar("event_type", { length: 100 }).notNull(),
  eventVersion: bigint("event_version", { mode: "number" }).notNull(), aggregateType: varchar("aggregate_type", { length: 100 }).notNull(), aggregateId: varchar("aggregate_id", { length: 100 }).notNull(),
  payload: json("payload").notNull(), occurredAt: datetime("occurred_at", { mode: "date", fsp: 3 }).notNull(),
})
const entity: UnversionedEntityDescriptor<RetryRow> = { name: "retryItem", primaryKey: "id", fields: { id: { type: "string" }, amount: { type: "number" } } }

describe("MySQL whole-operation retry", () => {
  let pool: Pool
  let harness: WholeOperationRetryHarness
  beforeAll(async () => {
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 12 })
    await pool.query("DROP TABLE IF EXISTS whole_retry_items, whole_retry_outbox")
    await pool.query("CREATE TABLE whole_retry_items (id VARCHAR(100) PRIMARY KEY, amount BIGINT NOT NULL) ENGINE=InnoDB")
    await pool.query("CREATE TABLE whole_retry_outbox (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NULL, idempotency_scope VARCHAR(255) NOT NULL, idempotency_key VARCHAR(255) NOT NULL, event_fingerprint VARCHAR(128) NOT NULL, event_type VARCHAR(100) NOT NULL, event_version INT NOT NULL, aggregate_type VARCHAR(100) NOT NULL, aggregate_id VARCHAR(100) NOT NULL, payload JSON NOT NULL, occurred_at DATETIME(3) NOT NULL, UNIQUE KEY whole_retry_outbox_uq (idempotency_scope, idempotency_key)) ENGINE=InnoDB")
    const registry = new DrizzleMySqlEntityRegistry().register(entity, items, { id: items.id, amount: items.amount })
    harness = {
      persistence: createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry }),
      outboxSinkFactory: createDrizzleMySqlOutboxSinkFactory(outbox, mapNestedOutboxRecord),
      entity,
      settleMs: 100,
      rows: async () => Object.fromEntries(((await pool.query<RowDataPacket[]>("SELECT id, amount FROM whole_retry_items"))[0]).map((row) => [row.id as string, Number(row.amount)])),
      outboxCount: async (aggregateId) => Number(((await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM whole_retry_outbox WHERE aggregate_id = ?", [aggregateId]))[0])[0]!.n),
    }
  })
  beforeEach(async () => {
    await pool.query("DELETE FROM whole_retry_items")
    await pool.query("DELETE FROM whole_retry_outbox")
    await pool.query("INSERT INTO whole_retry_items VALUES ('a', 0), ('b', 0)")
  })
  afterAll(async () => {
    await pool.query("DROP TABLE IF EXISTS whole_retry_items, whole_retry_outbox").catch(() => undefined)
    await pool.end()
  })

  it("without retry a real deadlock surfaces to one of the callers", async () => {
    await assertDeadlockSurfacesWithoutRetry(harness, `my-control-${Date.now()}`)
  }, 30_000)

  it("a real deadlock between two operations is retried as a whole: both succeed with one outbox record each", async () => {
    const { attempts } = await assertDeadlockRetried(harness, `my-deadlock-${Date.now()}`, { maxAttempts: 5, on: ["deadlock"], backoff: { initialMs: 10, maxMs: 100 } })
    expect(attempts.first! + attempts.second!).toBeGreaterThanOrEqual(3)
  }, 30_000)

  it("a real deadlock inside a savepoint destroys the victim's transaction: the failed rollback to the savepoint is fatal and the operation is retried as a whole", async () => {
    await assertDeadlockInsideSavepoint(harness, `my-sp-deadlock-${Date.now()}`, "operation-retried")
  }, 30_000)

  it("under a real deadlock retry a retry-safe effect runs once per attempt and a commit-only effect exactly once, after commit", async () => {
    await assertEffectTypingUnderDeadlockRetry(harness, `my-effects-${Date.now()}`, { maxAttempts: 5, on: ["deadlock"], backoff: { initialMs: 10, maxMs: 100 } })
  }, 30_000)
})

/**
 * The known first-allocation deadlock (docs/KNOWN-LIMITATIONS.md): concurrent first allocations of one `sequences` key
 * wait behind an inserter that rolls back, and InnoDB aborts one waiter as a deadlock victim. The sequence store takes
 * a connection rather than the framework's scoped provider, so this runs a test-local interactive-transaction provider
 * that hands the transaction's connection to `execute` and classifies failures exactly as the adapters do: a deadlock
 * (errno 1213) before commit is a `RetryablePersistenceError` and one at COMMIT a `TransactionRolledBackError`, both
 * `deadlock`.
 */
describe("MySQL first sequence allocation with whole-operation retry", () => {
  const DATABASE = "whole_retry_sequence"
  let pool: Pool

  const classify = (error: unknown, callbackCompleted: boolean): unknown => {
    if ((error as { errno?: number }).errno !== 1213) return error
    return callbackCompleted ? new TransactionRolledBackError("rolled back at commit", undefined, "deadlock") : new RetryablePersistenceError("Deadlock detected", undefined, "deadlock")
  }
  const provider = (): InteractiveTransactionProvider => {
    const self: InteractiveTransactionProvider = {
      dialect: "mysql",
      capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true } as never,
      repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
      runInTransaction: async (work) => {
        const connection: PoolConnection = await pool.getConnection()
        let completed = false
        try {
          await connection.beginTransaction()
          let result
          try { result = await work({ ...self, connection } as never) } catch (error) { await connection.rollback().catch(() => undefined); throw classify(error, false) }
          completed = true
          await connection.commit()
          return result
        } catch (error) {
          if (completed) await connection.rollback().catch(() => undefined)
          throw classify(error, completed)
        } finally { connection.release() }
      },
    }
    return self
  }

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    const url = new URL(mysqlCertificationUrl())
    url.pathname = `/${DATABASE}`
    pool = mysql.createPool({ uri: url.toString(), connectionLimit: 12 })
    await pool.query(mysqlSequenceSchemaSql())
  })
  afterAll(async () => {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })

  it("concurrent first allocations of one key all succeed and stay gapless when the operation retries", async () => {
    const scope = { kind: "platform", platformKey: "retry" } as const
    const scopeId = encodeExecutionScopeId(scope) as ExecutionScopeId
    const workers = 6
    let attempts = 0
    // Worker 0 inserts the key first and then rolls back while the others wait behind its lock: the known deadlock.
    const definitionFor = (index: number): StandardMutationOperationDefinition<Record<string, never>, number> => ({
      key: `seq-${index}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: { authorize: async () => ({ allowed: true }) },
      atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 10, on: ["deadlock"], backoff: { initialMs: 5, maxMs: 50 } } },
      execute: async ({ operation }) => {
        attempts++
        const connection = (operation.persistence as unknown as { connection: PoolConnection }).connection
        const store = new DrizzleMySqlSequenceStore(connection)
        const allocation = await allocateSequence(store, { scopeId, definition: { name: "retry-seq", reset: "never", padding: 1 } as never, at: new Date("2026-01-01T00:00:00.000Z") })
        if (index === 0) { await sleep(300); throw new BusinessRuleError("first inserter rolls back") }
        operation.addDurableEffect(effectFor(`seq-${index}`))
        return allocation.value
      },
    })
    const harness = { persistence: provider(), outboxSinkFactory: { create: () => ({ append: async () => undefined }) } }
    // The operation reaches for the raw connection of the transaction, which a plan-constrained view does not expose.
    const environment = (index: number) => environmentFor({ ...harness, entity, rows: async () => ({}), outboxCount: async () => 0 } as WholeOperationRetryHarness, `seq-${index}`, { requireMutationPlan: false })
    const first = runOperation({ operation: environment(0), definition: definitionFor(0), input: {} }).then(() => "committed", (error: unknown) => error)
    await sleep(100)
    const others = await Promise.all(Array.from({ length: workers - 1 }, (_, index) => runOperation({ operation: environment(index + 1), definition: definitionFor(index + 1), input: {} })))
    expect(await first).toBeInstanceOf(BusinessRuleError)
    expect([...others].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
    const [rows] = await pool.query<RowDataPacket[]>("SELECT value FROM sequences")
    expect(rows.map((row) => Number(row.value))).toEqual([5])
    // The rolled-back inserter plus six waiters deadlock: at least one operation had to be replayed.
    expect(attempts).toBeGreaterThan(workers)
  }, 60_000)
})
