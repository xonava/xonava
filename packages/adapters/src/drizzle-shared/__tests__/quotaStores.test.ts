import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { ConflictError, RetryablePersistenceError, encodeExecutionScopeId } from "@xonava/core/domain"
import { quotaBucketId, quotaReceiptId, QuotaExceededError, type QuotaRequest } from "@xonava/core/quota"
import { runQuotaStoreContractTests } from "@xonava/testing"
import { createFakeD1 } from "../../__tests__/support/fakeD1"
import { createScriptedMySqlPool, createScriptedPgPool, type PoolCall } from "../../__tests__/support/scriptedPool"
import { D1_QUOTA_SCHEMA_SQL, DrizzleD1QuotaStore } from "../../drizzle-d1"
import { DrizzleMySqlQuotaStore, mysqlQuotaSchemaSql } from "../../drizzle-mysql"
import { DrizzlePgQuotaStore, postgresQuotaSchemaSql } from "../../drizzle-pg"
import { createFrameworkErrorHandler } from "../../http/handleFrameworkCoreError"
import { QUOTA_ATTEMPTS } from "../quotaStore"

const migration = (path: string) => readFileSync(new URL(`../../../migrations/${path}.sql`, import.meta.url), "utf8")
const flat = (sql: string) => sql.split("\n").filter((line) => !line.startsWith("--")).join(" ").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").replace(/`/g, "").trim()

const scope = { kind: "tenant", tenantId: "t1" } as const
const request: QuotaRequest = { quotaKey: "exports", subject: { scope }, amount: 2, limit: 5, windowMs: 1000 }
const keyed: QuotaRequest = { ...request, idempotencyKey: "k1" }
const bucket = quotaBucketId(request)
const receiptId = quotaReceiptId({ ...request, idempotencyKey: "k1" })
const scopeId = encodeExecutionScopeId(scope)
const receiptRow = (patch: object = {}) => ({ r_bucket: bucket, r_amount: "2", r_limit: "5", r_used: "2", r_reset_at_ms: "3000", r_released: 0, ...patch })
const failure = (code: string) => Object.assign(new Error(code), { code })
/** Answers in turn; an Error is thrown. */
const inTurn = (...answers: unknown[]) => () => { const next = answers.shift(); if (next instanceof Error) throw next; return next }

function d1Store() {
  const binding = createFakeD1()
  for (const name of ["0006_schema_version", "0022_data_governance"]) for (const line of migration(`d1/${name}`).split("\n")) if (/^CREATE TABLE.*(schema_version|governance_holds)/.test(line)) binding.sqlite.exec(line)
  binding.sqlite.exec(D1_QUOTA_SCHEMA_SQL)
  return { binding, store: new DrizzleD1QuotaStore(binding as never) }
}

const shared = d1Store()
runQuotaStoreContractTests({ name: "sqlite", create: () => shared.store })

describe("quota tables", () => {
  it("are the same from a store's own DDL and from the reference migration", () => {
    expect(flat(migration("postgres/0025_quotas"))).toContain(flat(postgresQuotaSchemaSql("framework_test")))
    expect(flat(migration("d1/0026_quotas"))).toContain(flat(D1_QUOTA_SCHEMA_SQL))
    const mysql = flat(migration("mysql/0027_quotas"))
    for (const statement of mysqlQuotaSchemaSql()) expect(mysql).toContain(flat(statement).replace(" ENGINE=InnoDB", ""))
    expect(mysqlQuotaSchemaSql({ database: "app", tables: { quotaWindows: "w" } })[0]).toContain("`app`.`w`")
    expect(postgresQuotaSchemaSql()).toContain("public.quota_windows")
  })

  it("refuse an unsafe schema or table name", () => {
    expect(() => new DrizzlePgQuotaStore({} as never, "a; b")).toThrow(/Unsafe/)
    expect(() => postgresQuotaSchemaSql("a; b")).toThrow(/Unsafe/)
    expect(() => new DrizzleMySqlQuotaStore({} as never, { tables: { quotaWindows: "a b" } })).toThrow(/Unsafe/)
  })
})

describe("SQLite quota details", () => {
  it("refuses with the state it saw, and prunes within its limit across both tables", async () => {
    const { store, binding } = d1Store()
    await store.consume({ ...keyed, windowMs: 1 })
    await store.consume({ ...keyed, windowMs: 1, idempotencyKey: "k2", amount: 1 })
    await store.consume({ ...keyed, windowMs: 1e15, idempotencyKey: "k3" })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await store.countPrunable({ olderThanMs: 0, cap: 2 })).toEqual({ count: 2, capped: true })
    expect(await store.countPrunable({ olderThanMs: 0, cap: 9 })).toEqual({ count: 3, capped: false })
    expect(await store.prune({ olderThanMs: 0, limit: 2 })).toEqual({ deleted: 2 })
    expect(binding.sqlite.prepare("SELECT count(*) AS n FROM framework_quota_receipts").get()).toEqual({ n: 1 })
    expect(binding.sqlite.prepare("SELECT count(*) AS n FROM framework_quota_windows").get()).toEqual({ n: 2 })
    expect(await store.prune({ olderThanMs: 0 })).toEqual({ deleted: 1 })
    expect(await store.prune({ olderThanMs: 0 })).toEqual({ deleted: 0 })
  })

  it("copes with a binding that reports no results or counts", async () => {
    const empty = { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({}) }) }), batch: async () => [{}, {}, { results: [{ now_ms: 10 }] }] }
    const store = new DrizzleD1QuotaStore(empty as never)
    expect(await store.consume(request)).toEqual({ allowed: false, used: 0, remaining: 5, resetAt: 1000 })
    expect(await store.release({ ...request, idempotencyKey: "k" })).toEqual({ released: false })
    expect(await store.prune({ olderThanMs: 0 })).toEqual({ deleted: 0 })
    expect(await store.countPrunable({ olderThanMs: 0, cap: 5 })).toEqual({ count: 0, capped: false })
  })
})

describe("PostgreSQL quota store", () => {
  const open = (...answers: unknown[]) => { const pg = createScriptedPgPool(inTurn(...answers)); return { ...pg, store: new DrizzlePgQuotaStore(pg.pool, "s1") } }

  it("counts in one statement", async () => {
    const { store, calls } = open([{ used: "2", reset_at_ms: "3000", r_bucket: null }])
    expect(await store.consume(keyed)).toEqual({ allowed: true, used: 2, remaining: 3, resetAt: 3000 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.params).toEqual([receiptId, bucket, scopeId, "exports", 2, 5, 1000])
    expect(calls[0]!.sql).toContain("s1.quota_windows")
    expect(calls[0]!.sql).toContain("s1.quota_receipts")
    const plain = open([{ used: "2", reset_at_ms: "3000" }])
    await plain.store.consume(request)
    expect(plain.calls[0]!.params[0]).toBeNull()
  })

  it("repeats a receipt, or refuses the key", async () => {
    expect(await open([receiptRow()]).store.consume(keyed)).toEqual({ allowed: true, used: 2, remaining: 3, resetAt: 3000 })
    await expect(open([receiptRow({ r_released: 1 })]).store.consume(keyed)).rejects.toBeInstanceOf(ConflictError)
  })

  it("reads why it refused, and tries again when there is room by now", async () => {
    const refused = open([{ used: null, reset_at_ms: null }], [{ now_ms: "2500", used: "4", reset_at_ms: "3000" }])
    expect(await refused.store.consume(request)).toEqual({ allowed: false, used: 4, remaining: 1, resetAt: 3000 })
    expect(refused.calls[1]!.params).toEqual([bucket])
    const moved = open([{}], [{ now_ms: "3000", used: "5", reset_at_ms: "3000" }], [{ used: "2", reset_at_ms: "4000" }])
    expect(await moved.store.consume(request)).toEqual({ allowed: true, used: 2, remaining: 3, resetAt: 4000 })
    const never = createScriptedPgPool((call) => (call.sql.startsWith("WITH") ? [{}] : [{ now_ms: "1", used: "0", reset_at_ms: "1000" }]))
    await expect(new DrizzlePgQuotaStore(never.pool).consume(request)).rejects.toBeInstanceOf(RetryablePersistenceError)
    expect(never.calls).toHaveLength(2 * QUOTA_ATTEMPTS)
    expect(never.calls[0]!.sql).toContain("public.quota_windows")
  })

  it.each(["23505", "40P01", "40001"])("runs again after %s, a bounded number of times", async (code) => {
    const { store, calls } = open(failure(code), failure(code), [{ used: "2", reset_at_ms: "3000" }])
    expect(await store.consume(request)).toMatchObject({ allowed: true })
    expect(calls).toHaveLength(3)
    const released = open(failure(code), [{ n: 1 }])
    expect(await released.store.release({ ...request, idempotencyKey: "k1" })).toEqual({ released: true })
    const always = createScriptedPgPool(() => { throw failure(code) })
    const stuck = new DrizzlePgQuotaStore(always.pool)
    await expect(stuck.consume(request)).rejects.toMatchObject({ code })
    expect(always.calls).toHaveLength(QUOTA_ATTEMPTS)
    await expect(stuck.release({ ...request, idempotencyKey: "k1" })).rejects.toMatchObject({ code })
    expect(always.calls).toHaveLength(2 * QUOTA_ATTEMPTS)
  })

  it("does not repeat any other failure", async () => {
    const { store, calls } = open(failure("08006"), failure("08006"))
    await expect(store.consume(request)).rejects.toMatchObject({ code: "08006" })
    await expect(store.release({ ...request, idempotencyKey: "k1" })).rejects.toMatchObject({ code: "08006" })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.params).toEqual([receiptId])
  })

  it("prunes receipts, then counters, within one limit", async () => {
    const { store, calls } = open([{ deleted: 3 }], [{ deleted: 1 }])
    expect(await store.prune({ olderThanMs: 10, limit: 5 })).toEqual({ deleted: 4 })
    expect(calls.map((call) => call.params)).toEqual([[10, 5], [10, 2]])
    expect(calls.map((call) => /DELETE FROM (\S+)/.exec(call.sql)![1])).toEqual(["s1.quota_receipts", "s1.quota_windows"])
    // now() is stable, so the index on the window end serves the condition; clock_timestamp() is not.
    for (const call of calls) expect(call.sql).not.toContain("clock_timestamp")
    const full = open([{ deleted: 5 }])
    expect(await full.store.prune({ olderThanMs: 10, limit: 5 })).toEqual({ deleted: 5 })
    expect(full.calls).toHaveLength(1)
    expect(await open([], []).store.prune({ olderThanMs: 10 })).toEqual({ deleted: 0 })
    const count = open([{ n: 4 }])
    expect(await count.store.countPrunable({ olderThanMs: 10, cap: 4 })).toEqual({ count: 4, capped: true })
    expect(count.calls[0]!.params).toEqual([10, 4])
    expect(await open([]).store.release({ ...request, idempotencyKey: "k1" })).toEqual({ released: false })
  })
})

describe("MySQL quota store", () => {
  const open = (respond: (call: PoolCall) => unknown) => { const mysql = createScriptedMySqlPool(respond); return { ...mysql, store: new DrizzleMySqlQuotaStore(mysql.pool as never) } }
  /** A counter with `used` units until 3000, at the time 2500; `receipt` appears to reads made inside the transaction. */
  const state = (used: number, receipt?: { row: object; via?: PoolCall["via"] }, resetAt = 3000, now = 2500) => (call: PoolCall): unknown => {
    if (call.sql.includes("AS r_bucket")) return receipt !== undefined && (receipt.via === undefined || receipt.via === call.via) ? [receipt.row] : []
    if (call.sql.startsWith("SELECT")) return [{ used: String(used), reset_at_ms: String(resetAt), now_ms: String(now) }]
    return { affectedRows: 1 }
  }
  const writes = (calls: readonly PoolCall[]) => calls.filter((call) => /^(INSERT|UPDATE|DELETE)/.test(call.sql)).map((call) => [call.sql.split(" ", 3).join(" ").replace(/`/g, ""), call.params])

  it("locks, then reads, then writes, and commits", async () => {
    const { store, calls, events } = open(state(2))
    expect(await store.consume(keyed)).toEqual({ allowed: true, used: 4, remaining: 1, resetAt: 3000 })
    expect(events).toEqual(["begin", "commit", "release"])
    expect(writes(calls)).toEqual([
      ["INSERT INTO quota_windows", [bucket, scopeId, "exports"]], ["UPDATE quota_windows SET", [4, 3000, bucket]],
      ["INSERT INTO quota_receipts", [receiptId, scopeId, bucket, 2, 5, 4, 3000]],
    ])
    expect(calls.find((call) => call.sql.includes("FOR UPDATE"))!.params).toEqual([bucket])
  })

  it("starts a new window at the edge, stays in a newer one, and writes no receipt without a key", async () => {
    const edge = open(state(5, undefined, 3000, 3000))
    expect(await edge.store.consume(request)).toEqual({ allowed: true, used: 2, remaining: 3, resetAt: 4000 })
    expect(writes(edge.calls)).toHaveLength(2)
    expect(await open(state(5, undefined, 3000, 1000)).store.consume(request)).toEqual({ allowed: false, used: 5, remaining: 0, resetAt: 3000 })
  })

  it("rolls back a refusal and a repeated key", async () => {
    const full = open(state(4))
    expect(await full.store.consume(request)).toEqual({ allowed: false, used: 4, remaining: 1, resetAt: 3000 })
    expect(full.events).toEqual(["begin", "rollback", "release"])
    const raced = open(state(4, { row: receiptRow(), via: "connection" }))
    expect(await raced.store.consume(keyed)).toMatchObject({ allowed: true, used: 2 })
    expect(raced.events).toEqual(["begin", "rollback", "release"])
    const known = open(state(4, { row: receiptRow() }))
    expect(await known.store.consume(keyed)).toMatchObject({ allowed: true, used: 2 })
    expect(known.events).toEqual([])
  })

  it("creates no counter for an amount above the whole limit", async () => {
    const { store, calls, events } = open(state(1))
    expect(await store.consume({ ...request, amount: 6 })).toEqual({ allowed: false, used: 1, remaining: 4, resetAt: 3000 })
    expect(writes(calls)).toEqual([])
    expect(events).toEqual([])
    await expect(open(state(1, { row: receiptRow() })).store.consume({ ...keyed, amount: 6 })).rejects.toBeInstanceOf(ConflictError)
  })

  it("runs again after a deadlock or a lost key, a bounded number of times, and never after another failure", async () => {
    for (const lost of [Object.assign(new Error("deadlock"), { errno: 1213, code: "ER_LOCK_DEADLOCK" }), Object.assign(new Error("duplicate"), { errno: 1062, code: "ER_DUP_ENTRY" })]) {
      let failures = 2
      const { store, events } = open((call) => { if (call.sql.startsWith("UPDATE") && failures-- > 0) throw lost; return state(0)(call) })
      expect(await store.consume(request)).toMatchObject({ allowed: true })
      expect(events).toEqual(["begin", "rollback", "release", "begin", "rollback", "release", "begin", "commit", "release"])
      const always = open((call) => { if (call.sql.startsWith("UPDATE")) throw lost; return state(0)(call) })
      await expect(always.store.consume(request)).rejects.toBe(lost)
      expect(always.events.filter((event) => event === "begin")).toHaveLength(QUOTA_ATTEMPTS)
    }
    const down = new Error("lost connection")
    const other = open((call) => { if (call.sql.startsWith("UPDATE")) throw down; return state(0)(call) })
    await expect(other.store.consume(request)).rejects.toBe(down)
    expect(other.events).toEqual(["begin", "rollback", "release"])
  })

  it("closes a connection whose rollback fails", async () => {
    const down = new Error("gone")
    const connection = { beginTransaction: async () => { throw down }, rollback: async () => { throw new Error("rollback") }, release: vi.fn(), destroy: vi.fn() }
    await expect(new DrizzleMySqlQuotaStore({ getConnection: async () => connection } as never).consume(request)).rejects.toBe(down)
    expect(connection.destroy).toHaveBeenCalledOnce()
    expect(connection.release).not.toHaveBeenCalled()
  })

  it("gives back to the open window of the receipt only", async () => {
    const key = { quotaKey: "exports", subject: { scope }, idempotencyKey: "k1" }
    const back = open(state(4, { row: receiptRow() }))
    expect(await back.store.release(key)).toEqual({ released: true })
    expect(writes(back.calls)).toEqual([["UPDATE quota_receipts SET", [receiptId]], ["UPDATE quota_windows SET", [2, bucket]]])
    expect(back.events).toEqual(["begin", "commit", "release"])
    for (const [resetAt, now] of [[4000, 2500], [3000, 3000]] as const) {
      const late = open(state(4, { row: receiptRow() }, resetAt, now))
      expect(await late.store.release(key)).toEqual({ released: false })
      expect(writes(late.calls)).toHaveLength(1)
    }
    const pruned = open((call) => (call.sql.includes("AS r_bucket") ? [receiptRow()] : call.sql.startsWith("SELECT") ? [] : {}))
    expect(await pruned.store.release(key)).toEqual({ released: false })
    for (const receipt of [undefined, { row: receiptRow({ r_released: 1 }) }]) {
      const none = open(state(4, receipt))
      expect(await none.store.release(key)).toEqual({ released: false })
      expect(none.events).toEqual([])
    }
    let reads = 0
    const twice = open((call) => (call.sql.includes("AS r_bucket") ? [receiptRow({ r_released: reads++ })] : state(4)(call)))
    expect(await twice.store.release(key)).toEqual({ released: false })
    expect(writes(twice.calls)).toEqual([])
    expect(twice.events).toEqual(["begin", "rollback", "release"])
  })

  it("prunes receipts, then counters, within one limit, again after a deadlock", async () => {
    const answers = inTurn(Object.assign(new Error("deadlock"), { errno: 1213 }), { affectedRows: 3 }, { affectedRows: 1 })
    const { store, calls } = open(answers)
    expect(await store.prune({ olderThanMs: 10, limit: 5 })).toEqual({ deleted: 4 })
    expect(calls.map((call) => call.params)).toEqual([[10, 5, 10], [10, 5, 10], [10, 2, 10]])
    const full = open(() => ({ affectedRows: 5 }))
    expect(await full.store.prune({ olderThanMs: 10, limit: 5 })).toEqual({ deleted: 5 })
    expect(full.calls).toHaveLength(1)
    const count = open(() => [{ n: "2" }])
    expect(await count.store.countPrunable({ olderThanMs: 10, cap: 4 })).toEqual({ count: 2, capped: false })
    expect(count.calls[0]!.params).toEqual([10, 4, 10, 4])
  })
})

it("a refused quota answers 429 with Retry-After, as a rate limit does", async () => {
  const response = createFrameworkErrorHandler()(new QuotaExceededError({ quota: "exports", amount: 1, limit: 5, used: 5, resetAt: 3000, nowMs: 1500 }))
  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("2")
  const body = JSON.stringify(await response.json())
  expect(body).toContain("RATE_LIMIT_EXCEEDED")
  expect(body).not.toContain("exports")
})
