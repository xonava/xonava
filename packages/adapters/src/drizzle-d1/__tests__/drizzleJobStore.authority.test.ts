import { describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { createDurableExecutionAuthority, encodeDurableExecutionAuthority, decodeDurableExecutionAuthority } from "@xonava/core/security"
import { createDrizzleJobStore } from "../drizzleJobStore"
import { createScriptedDb } from "../../__tests__/support/scriptedDb"
import { assertAuthorityColumn, readStoredAuthority } from "../../drizzle-shared/executionAuthority"

const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const jobs = sqliteTable("authority_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"), idempotencyScope: text("idempotency_scope"),
  fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"), resultPayload: text("result_payload"), metadata: text("metadata"),
  createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at"), partitionKey: text("partition_key"), authority: text("authority"),
})
const executions = sqliteTable("authority_execs", {
  id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"),
  startedAt: ts("started_at"), finishedAt: ts("finished_at"),
})
const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const scope = { kind: "tenant", tenantId: "t1" } as const
const requester = { scope: "tenant", tenantId: "t1", actorId: "u" } as never
const newJob = { jobType: "mail", jobVersion: 1, payload: { a: 1 }, executionScope: scope, maxAttempts: 3, runAt: RUN_AT } as never
const actor = { id: "alice", kind: "human", authentication: { kind: "authenticated", method: "t", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as const
const issued = createDurableExecutionAuthority({
  from: { provenance: { format: "framework.authority-provenance", formatVersion: 1, actor, subject: actor, source: { kind: "route", routeKey: "r" }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, grantId: "g", purpose: "p", reason: "r", delegationChain: [], policy: { policyKey: "k", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-01-01T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-01-01T00:00:00.000Z", correlationId: "c" } as never },
  causation: { kind: "operation", operationId: "op" }, basis: { kind: "grant" }, definitionVersion: 1, now: new Date("2026-02-01T00:00:00.000Z"),
})
const row = (overrides: Record<string, unknown> = {}) => ({
  id: "j1", jobType: "mail", jobVersion: 1, tenantId: "t1", scope: "tenant", scopeKey: null, payload: '{"a":1}', status: "pending", priority: 0, attempts: 0, maxAttempts: 3, runAt: RUN_AT.getTime(), nextAttemptAt: RUN_AT.getTime(),
  leaseOwner: null, leaseExpiresAt: null, claimToken: null, idempotencyKey: null, fingerprint: "v1:abc", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null,
  createdAt: RUN_AT.getTime(), startedAt: null, completedAt: null, authority: null, ...overrides,
})
function build(handler: Parameters<typeof createScriptedDb>[1], withColumn = true) {
  const scripted = createScriptedDb("sqlite", handler)
  const { authority, ...rest } = getTableColumns(jobs)
  const store = createDrizzleJobStore(scripted.db as never, { jobsTable: jobs, executionsTable: executions, columnMap: { jobs: (withColumn ? { ...rest, authority } : rest) as never, executions: getTableColumns(executions) as never } })
  return { store, ops: scripted.ops }
}

describe("D1 job store: execution authority", () => {
  it("fixture authority is for the tenant scope", () => {
    expect(issued.scope).toEqual(scope)
  })
  it("persists the canonical authority text with the insert and reads it back", async () => {
    const text = encodeDurableExecutionAuthority(issued)
    const { store, ops } = build((op) => (op.kind === "select" ? [row({ authority: text })] : { rowCount: 1 }))
    const job = await store.enqueue({ job: newJob, requester, authority: issued })
    expect(ops[0]!.values).toMatchObject({ authority: text })
    expect(job.authority).toEqual(issued)
  })
  it("writes no authority value for a job without one, and reads it as null", async () => {
    const { store, ops } = build((op) => (op.kind === "select" ? [row()] : { rowCount: 1 }))
    const job = await store.enqueue({ job: newJob, requester })
    expect(Object.keys(ops[0]!.values as object)).not.toContain("authority")
    expect(job.authority).toBeNull()
  })
  it("refuses authority it cannot persist or that is not issued, before any write", async () => {
    const noColumn = build(() => [], false)
    await expect(noColumn.store.enqueue({ job: newJob, requester, authority: issued })).rejects.toThrow(/Job store column map has no 'authority' column/)
    expect(noColumn.ops).toHaveLength(0)
    const forged = build(() => [])
    await expect(forged.store.enqueue({ job: newJob, requester, authority: { ...issued } })).rejects.toThrow(/issued by createDurableExecutionAuthority/)
    expect(forged.ops).toHaveLength(0)
  })
  it("reports a corrupt column as invalid, never as missing", async () => {
    const { store } = build((op) => (op.kind === "select" ? [row({ authority: "{corrupt" })] : { rowCount: 1 }))
    const job = await store.enqueue({ job: newJob, requester })
    expect(job.authority).not.toBeNull()
    expect(() => decodeDurableExecutionAuthority(job.authority)).toThrow()
  })
})

describe("D1 job store: authority-less rows are not claimed", () => {
  const claimSql = async (args: Record<string, unknown>, withColumn = true) => {
    const { store, ops } = build((op) => (op.kind === "update" ? [] : []), withColumn)
    await store.claimDue({ limit: 5, workerId: "w", leaseDurationMs: 1000, requester: system(), ...args } as never)
    return ops.map((op) => op.where?.sql ?? "").join("\n")
  }
  const system = () => ({ scope: "tenant", tenantId: "t1", actorId: "u" })
  it("adds the non-null authority filter to the claim and to the partition-head scan only when asked", async () => {
    const strict = await claimSql({ requireAuthority: true })
    expect(strict.match(/"authority" is not null/gi)).toHaveLength(2)
    expect(await claimSql({})).not.toMatch(/"authority" is not null/i)
  })
  it("fails when asked to filter a table that has no authority column", async () => {
    const { store } = build(() => [], false)
    await expect(store.claimDue({ limit: 5, workerId: "w", leaseDurationMs: 1000, requester: system(), requireAuthority: true } as never)).rejects.toThrow(/Job store column map has no 'authority' column/)
  })
  it("counts the authority-less pending rows, and reports zero without the column", async () => {
    const counting = build((op) => (op.kind === "select" ? [{ waiting: "4" }] : []))
    expect(await counting.store.countWithoutAuthority!({ requester: system() as never })).toBe(4)
    expect(counting.ops[0]!.where?.sql).toMatch(/"authority" is null/i)
    expect(await build(() => []).store.countWithoutAuthority!({ requester: system() as never })).toBe(0)
    expect(await build(() => [{}]).store.countWithoutAuthority!({ requester: system() as never })).toBe(0)
    expect(await build(() => [{ waiting: "9" }], false).store.countWithoutAuthority!({ requester: system() as never })).toBe(0)
  })
})

describe("stored authority helpers", () => {
  it("reads null, undefined and empty as no authority, valid text as authority, anything else as an invalid marker", () => {
    expect(readStoredAuthority(null)).toBeNull()
    expect(readStoredAuthority(undefined)).toBeNull()
    expect(readStoredAuthority("")).toBeNull()
    expect(readStoredAuthority(encodeDurableExecutionAuthority(issued))).toEqual(issued)
    const corrupt = readStoredAuthority("{x")
    expect(corrupt).not.toBeNull()
    expect(Object.isFrozen(corrupt)).toBe(true)
    expect(() => decodeDurableExecutionAuthority(corrupt)).toThrow()
    expect(readStoredAuthority(JSON.stringify({ ...JSON.parse(encodeDurableExecutionAuthority(issued)), formatVersion: 2 }))).not.toEqual(issued)
  })
  it("refuses to persist authority without a column", () => {
    expect(() => assertAuthorityColumn(false, "Job store")).toThrow(ConfigurationError)
    expect(() => assertAuthorityColumn(true, "Job store")).not.toThrow()
  })
})
