import { describe, expect, it } from "vitest"
import { getTableColumns, type SQL } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { createPgFrameworkSchema } from "../schema"
import { createDrizzleJobStore } from "../drizzleJobStore"
import { createScriptedDb, renderSql, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const { jobs, jobExecutions: executions } = createPgFrameworkSchema()
const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const row = (id: string, tenantId: string | null, over: Record<string, unknown> = {}) => ({
  id, jobType: "t", jobVersion: 1, tenantId, scope: tenantId === null ? "system" : "tenant", scopeKey: null, payload: "{}", status: "running", priority: 0, attempts: 0, maxAttempts: 3,
  runAt: RUN_AT, nextAttemptAt: null, leaseOwner: "w", leaseExpiresAt: RUN_AT, claimToken: "c", idempotencyKey: null, fingerprint: "v1:x", metadata: null, createdAt: RUN_AT, startedAt: null, completedAt: null, partitionKey: null, ...over,
})

interface Script {
  /** Due tenants, ascending; `null` among them means jobs without a tenant are due. */
  groups: (string | null)[]
  /** Jobs still due per group. */
  backlog?: Record<string, number>
  running?: Record<string, number>
  locked?: (tenant: string) => boolean
  session?: "plain" | "transactional" | "no-execute" | "no-transaction"
  /** Return each claimed batch latest first, as RETURNING promises no order. */
  reversed?: boolean
  /** Answer the lock and count queries with no row. */
  silent?: boolean
  authorityColumn?: false
}

function build(script: Script) {
  const backlog = new Map(script.groups.map((group) => [group, script.backlog?.[group ?? "-"] ?? 10]))
  const statements: { sql: string; params: readonly unknown[] }[] = []
  let transactions = 0
  let sequence = 0
  const scripted = createScriptedDb("pg", (op) => {
    const where = op.where?.sql ?? ""
    const params = op.where?.params ?? []
    if (op.kind === "select" && where.includes('"lease_expires_at" > now()') && op.fields && "n" in (op.fields as object)) return script.silent ? [] : [{ n: String(script.running?.[params[1] as string] ?? 0) }]
    if (op.kind === "select" && op.orderBy) {
      // The tenant seek: the first due tenant inside the bounds the store put in the statement.
      const after = /"tenant_id" > \$(\d+)/.exec(where)
      const through = /"tenant_id" <= \$(\d+)/.exec(where)
      const next = script.groups.filter((group): group is string => group !== null && backlog.get(group)! > 0)
        .find((group) => (after === null || group > (params[Number(after[1]) - 1] as string)) && (through === null || group <= (params[Number(through[1]) - 1] as string)))
      return next === undefined ? [] : [{ tenantId: next }]
    }
    if (op.kind === "select" && where.includes('"tenant_id" is null')) return (backlog.get(null) ?? 0) > 0 ? [{ id: "x" }] : []
    if (op.kind === "update" && op.returning) {
      statements.push(op.where!)
      const group = where.includes('"tenant_id" is null and') ? null : params.find((param) => script.groups.includes(param as string)) as string
      const limit = Number(params[params.lastIndexOf(params.filter((param) => typeof param === "number").at(-1)!)])
      const take = Math.min(limit, backlog.get(group) ?? 0)
      backlog.set(group, backlog.get(group)! - take)
      const claimed = Array.from({ length: take }, () => { sequence += 1; return row(`j${String(sequence).padStart(3, "0")}`, group) })
      return script.reversed ? claimed.reverse() : claimed
    }
    return []
  })
  const executed: { sql: string; params: unknown[] }[] = []
  const session = script.session === "plain" ? scripted.db : {
    ...scripted.db,
    transaction: async <T>(run: (db: unknown) => Promise<T>): Promise<T> => { transactions += 1; return run(session) },
    execute: async (query: SQL) => {
      const rendered = renderSql("pg", query)!
      executed.push({ sql: rendered.sql, params: [...rendered.params] })
      const tenantId = String(rendered.params[0]).replace("xonava:job-tenant:", "")
      return script.silent ? [] : [{ locked: script.locked?.(tenantId) ?? true }]
    },
  }
  if (script.session === "no-execute") delete (session as { execute?: unknown }).execute
  if (script.session === "no-transaction") delete (session as { transaction?: unknown }).transaction
  const { authority, ...withoutAuthority } = getTableColumns(jobs)
  const jobColumns = script.authorityColumn === false ? withoutAuthority : { ...withoutAuthority, authority }
  const store = createDrizzleJobStore(session as never, { jobsTable: jobs, executionsTable: executions, columnMap: { jobs: jobColumns as never, executions: getTableColumns(executions) as never } })
  const claim = async (limit: number, fairness: object = {}, extra: object = {}) =>
    (await store.claimDue({ limit, workerId: "w", leaseDurationMs: 1000, requester: { scope: "system" }, fairness, ...extra } as never)).map((job) => job.tenantId ?? "-")
  const ids = async (limit: number, fairness: object = {}) => (await store.claimDue({ limit, workerId: "w", leaseDurationMs: 1000, requester: { scope: "system" }, fairness } as never)).map((job) => job.id)
  return { store, claim, ids, ops: scripted.ops, statements, executed, transactions: () => transactions }
}

describe("PostgreSQL job store: fair claims", () => {
  it("claims each group's share with the plain claim's statement narrowed to that tenant", async () => {
    const { claim, statements, ops } = build({ groups: [null, "a", "b"] })
    expect(await claim(5)).toEqual(["-", "a", "b", "-", "a"])
    expect(statements).toHaveLength(3)
    const [none, a, b] = statements
    expect(none!.sql).toContain('"tenant_id" is null')
    expect(a!.params).toContain("a")
    expect(b!.params).toContain("b")
    for (const statement of statements) {
      expect(statement.sql).toContain("FOR UPDATE SKIP LOCKED")
      expect(statement.sql).toContain('"scope" in (')
      expect(statement.params).toEqual(expect.arrayContaining(["system", "tenant"]))
    }
    // The dead-letter sweep runs over the same scopes, before any claim.
    expect(ops[0]!.where!.sql).toContain('"scope" in (')
  })

  it("seeks one tenant at a time and continues from the last group of the previous claim", async () => {
    const { claim, ops } = build({ groups: ["a", "b", "c"] })
    expect(await claim(2)).toEqual(["a", "b"])
    expect(await claim(2)).toEqual(["c", "a"])
    const seeks = ops.filter((op) => op.kind === "select" && op.orderBy)
    expect(seeks.every((op) => op.limit === 1 && op.orderBy!.sql.includes('"tenant_id" asc'))).toBe(true)
  })

  it("keeps a tenant or platform requester inside its own scope", async () => {
    const { claim, statements } = build({ groups: ["a"] })
    await claim(1, {}, { requester: { scope: "tenant", tenantId: "a", actorId: "u" } })
    expect(statements[0]!.sql).not.toContain('"scope" in (')
    expect(statements[0]!.params).toEqual(expect.arrayContaining(["tenant", "a"]))
  })

  it("counts a tenant's running jobs under its try-lock in one transaction and claims only the room left", async () => {
    const { claim, executed, transactions, statements } = build({ groups: [null, "a", "b", "c"], running: { a: 2, b: 3 } })
    expect(await claim(12, { maxRunningPerTenant: 3 })).toEqual(["-", "a", "c", "-", "c", "-", "c", "-", "-", "-", "-", "-"])
    expect(transactions()).toBe(1)
    expect(executed.map((call) => call.params[0])).toEqual(["xonava:job-tenant:a", "xonava:job-tenant:b", "xonava:job-tenant:c"])
    expect(executed[0]!.sql).toContain("pg_try_advisory_xact_lock(hashtextextended(")
    // Nothing is claimed for the tenant at its limit.
    expect(statements.some((statement) => statement.params.includes("b"))).toBe(false)
  })

  it("leaves a tenant another dispatcher holds", async () => {
    const { claim } = build({ groups: ["a", "b"], locked: (tenant) => tenant !== "a" })
    expect(await claim(4, { maxRunningPerTenant: 9 })).toEqual(["b", "b", "b", "b"])
  })

  it("needs no transaction without a limit and refuses a limit on a session that has none", async () => {
    const plain = build({ groups: ["a"], session: "plain" })
    expect(await plain.claim(1)).toEqual(["a"])
    await expect(plain.claim(1, { maxRunningPerTenant: 1 })).rejects.toThrow(/transaction and execute/)
    await expect(plain.claim(1, { maxRunningPerTenant: 1 })).rejects.toThrow(ConfigurationError)
    await expect(plain.claim(1, { other: 1 })).rejects.toThrow(/no setting 'other'/)
  })

  it("requires the authority column for a claim by authority", async () => {
    const { claim, statements } = build({ groups: ["a"] })
    await claim(1, {}, { requireAuthority: true })
    expect(statements[0]!.sql).toContain('"authority" is not null')
  })

  it("claims by authority only when asked to, in the seek as in the claim", async () => {
    const without = build({ groups: [null, "a"] })
    await without.claim(2)
    for (const op of without.ops) expect(op.where?.sql ?? "").not.toContain('"authority"')
    const withAuthority = build({ groups: [null, "a"] })
    await withAuthority.claim(2, {}, { requireAuthority: true })
    const seeks = withAuthority.ops.filter((op) => op.kind === "select" && (op.orderBy !== undefined || op.where!.sql.includes('"tenant_id" is null')) && op.where!.sql.includes('"next_attempt_at"'))
    expect(seeks.length).toBeGreaterThan(0)
    for (const seek of seeks) expect(seek.where!.sql).toContain('"authority" is not null')
    const unmapped = build({ groups: ["a"], authorityColumn: false })
    expect(await unmapped.claim(1)).toEqual(["a"])
    await expect(unmapped.claim(1, {}, { requireAuthority: true })).rejects.toThrow(/Job store column map/)
  })

  it.each(["no-execute", "no-transaction"] as const)("refuses a limit on a session with %s", async (session) => {
    await expect(build({ groups: ["a"], session }).claim(1, { maxRunningPerTenant: 1 })).rejects.toThrow(/transaction and execute/)
  })

  it("bounds the wrapped seek by the group the ring started after", async () => {
    const { claim, ops } = build({ groups: [null, "a", "b", "c"] })
    expect(await claim(3)).toEqual(["-", "a", "b"])
    const before = ops.length
    expect(await claim(4)).toEqual(["c", "-", "a", "b"])
    const bounded = ops.slice(before).filter((op) => op.kind === "select" && op.orderBy && op.where!.sql.includes('"tenant_id" <= $'))
    expect(bounded.length).toBeGreaterThan(0)
    for (const seek of bounded) expect(seek.where!.params).toContain("b")
    // A ring that stopped at the jobs without a tenant ends there: no tenant is sought for past them.
    const alone = build({ groups: [null, "a"] })
    await alone.claim(1)
    const from = alone.ops.length
    await alone.claim(2)
    expect(alone.ops.slice(from).filter((op) => op.kind === "select" && op.orderBy && !op.where!.sql.includes('"tenant_id" > $')).length).toBeLessThanOrEqual(1)
  })

  it("never takes more than the room a tenant had, over several rounds of one claim", async () => {
    const { claim, statements } = build({ groups: ["a", "b"], backlog: { a: 10, b: 1 } })
    expect(await claim(8, { maxRunningPerTenant: 3 })).toEqual(["a", "b", "a", "a"])
    // Once a tenant's room is used up no statement is run for it: a locking LIMIT 0 would still cost a round trip.
    expect(statements.filter((statement) => statement.params.includes("a"))).toHaveLength(1)
  })

  it("hands back each tenant's batch in claim order", async () => {
    expect(await build({ groups: ["a"], reversed: true }).ids(3)).toEqual(["j001", "j002", "j003"])
  })

  it("treats a lock query with no answer as not held and a count with no answer as nothing running", async () => {
    expect(await build({ groups: ["a"], silent: true }).claim(2, { maxRunningPerTenant: 2 })).toEqual([])
  })
})
