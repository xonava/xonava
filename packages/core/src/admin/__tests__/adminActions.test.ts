import { describe, expect, it, vi } from "vitest"
import { CancelledError, ConfigurationError, ConflictError, ForbiddenError, NotFoundError, TimeoutError, ValidationError, encodeExecutionScopeId } from "../../domain"
import { OperationCommittedEffectError } from "../../operation/atomicBatchOperationPipeline"
import { createAdminRunner, type AdminAction, type AdminChangeResult, type AdminPage, type AdminPruneResult, type JobView } from ".."
import { allowAll, bound, delivery, harness, job, patched, principal, T0, workflow } from "./adminFixtures"

const tenant = { kind: "tenant", tenantId: "t1" } as const
const run = (h: ReturnType<typeof harness>, action: Record<string, unknown>, options?: Parameters<ReturnType<typeof createAdminRunner>["run"]>[1]) => createAdminRunner(h.config).run(action, options)

describe("jobs", () => {
  it("lists newest first through the store's requester scope, paged, as safe views", async () => {
    const h = harness({ jobSeed: [job("j1"), job("j2", { status: "failed", leaseOwner: "w", claimToken: "secret-token", leaseExpiresAt: T0 }), job("j3")] })
    const first = await run(h, { action: "jobs.list", limit: 2 }) as AdminPage<JobView>
    expect(first.rows.map((row) => row.id)).toEqual(["j3", "j2"])
    expect(first.pageInfo).toEqual({ nextCursor: "j2", limit: 2 })
    const second = await run(h, { action: "jobs.list", limit: 2, cursor: first.pageInfo.nextCursor! }) as AdminPage<JobView>
    expect(second.rows.map((row) => row.id)).toEqual(["j1"])
    expect(second.pageInfo.nextCursor).toBeNull()
    const json = JSON.stringify(first)
    expect(json).not.toContain("secret-token")
    expect(json).not.toContain("payload")
    expect(h.jobs.admin.list).toHaveBeenCalledWith(expect.objectContaining({ requester: { scope: "platform", actorId: "operator-1" }, limit: 2 }))
  })

  it("shows a payload only on request", async () => {
    const h = harness({ jobSeed: [job("j1", { resultPayload: "{\"ok\":1}", metadata: { a: 1 } })] })
    const plain = await run(h, { action: "jobs.get", jobId: "j1" }) as JobView
    expect(plain).not.toHaveProperty("payload")
    const full = await run(h, { action: "jobs.get", jobId: "j1", includePayload: true }) as JobView
    expect(full).toMatchObject({ payload: "{\"to\":\"a\"}", resultPayload: "{\"ok\":1}", metadata: { a: 1 } })
  })

  it("reports a job outside the requester's scope as not found", async () => {
    const h = harness({ scope: tenant, jobSeed: [job("other", { scope: "tenant", tenantId: "t2" }), job("mine", { scope: "tenant", tenantId: "t1" })] })
    await expect(run(h, { action: "jobs.get", jobId: "other" })).rejects.toBeInstanceOf(NotFoundError)
    await expect(run(h, { action: "jobs.get", jobId: "mine" })).resolves.toMatchObject({ id: "mine" })
  })

  it("never lets a tenant operator name another tenant's scope", async () => {
    const h = harness({ scope: tenant, jobSeed: [job("other", { scope: "tenant", tenantId: "t2" })] })
    await expect(run(h, { action: "jobs.list", scope: { kind: "tenant", tenantId: "t2" } })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(run(h, { action: "jobs.list", scope: { kind: "platform" } })).rejects.toBeInstanceOf(ForbiddenError)
    expect(h.jobs.admin.list).not.toHaveBeenCalled()
  })

  it("lets a platform operator address a tenant scope the authorizer approved", async () => {
    const h = harness({ jobSeed: [job("a", { scope: "tenant", tenantId: "t2" })] })
    const page = await run(h, { action: "jobs.list", scope: { kind: "tenant", tenantId: "t2" } }) as AdminPage<JobView>
    expect(page.rows).toHaveLength(1)
    expect(h.jobs.admin.list).toHaveBeenCalledWith(expect.objectContaining({ requester: { scope: "tenant", tenantId: "t2", actorId: "operator-1" } }))
  })

  it("requires a scope from an application-scoped operator", async () => {
    const h = harness({ scope: { kind: "application", applicationKey: "app" } })
    await expect(run(h, { action: "jobs.list" })).rejects.toBeInstanceOf(ValidationError)
  })

  it("retries a dead job only with confirmation and audits it", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "dead_letter", currentAttempt: 5 })] })
    await expect(run(h, { action: "jobs.retry", jobId: "j1" })).rejects.toBeInstanceOf(ValidationError)
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
    expect(await run(h, { action: "jobs.retry", jobId: "j1", confirm: true })).toEqual({ applied: true })
    expect(h.jobs.jobs.get("j1")).toMatchObject({ status: "pending", currentAttempt: 0 })
    expect(h.audits).toHaveLength(1)
    expect(h.audits[0]).toMatchObject({ action: "admin.jobs.retry", resourceType: "job", resourceId: "j1", actor: principal() })
    expect(h.audits[0]!.oldValue).toEqual({ jobId: "j1" })
    expect(h.audits[0]!.newValue).toEqual({ applied: true })
  })

  it("does not apply a retry to a job a worker holds, and says why", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: "w1", leaseExpiresAt: new Date(T0.getTime() + 60_000) })] })
    const result = await run(h, { action: "jobs.retry", jobId: "j1", confirm: true }) as AdminChangeResult
    expect(result).toEqual({ applied: false, reason: "INVALID_STATE", status: "running" })
    expect(h.jobs.jobs.get("j1")!.leaseOwner).toBe("w1")
    expect(h.audits[0]!.newValue).toEqual(result)
  })

  it("refuses to retry or cancel an unknown job", async () => {
    const h = harness()
    await expect(run(h, { action: "jobs.retry", jobId: "none", confirm: true })).rejects.toBeInstanceOf(NotFoundError)
    await expect(run(h, { action: "jobs.cancel", jobId: "none", confirm: true })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.audits).toHaveLength(0)
  })

  it("cancels a pending job with a reason", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    expect(await run(h, { action: "jobs.cancel", jobId: "j1", reason: "duplicate", confirm: true })).toEqual({ applied: true })
    expect(h.jobs.store.cancel).toHaveBeenCalledWith(expect.objectContaining({ jobId: "j1", reason: "duplicate" }))
    expect(h.audits[0]!.oldValue).toEqual({ jobId: "j1", reason: "duplicate" })
  })

  it("refuses to cancel a job whose lease is live unless forced, and names the owner without its token", async () => {
    const leased = job("j1", { status: "running", leaseOwner: "worker-9", claimToken: "tok-1", leaseExpiresAt: new Date(T0.getTime() + 60_000) })
    const h = harness({ jobSeed: [leased] })
    const error = await run(h, { action: "jobs.cancel", jobId: "j1", confirm: true }).catch((e: unknown) => e) as Error
    expect(error).toBeInstanceOf(ConflictError)
    expect(error.message).toContain("worker-9")
    expect(error.message).not.toContain("tok-1")
    expect(h.jobs.store.cancel).not.toHaveBeenCalled()
    expect(await run(h, { action: "jobs.cancel", jobId: "j1", force: true, confirm: true })).toEqual({ applied: true })
    expect(h.jobs.jobs.get("j1")).toMatchObject({ status: "cancelled", leaseOwner: null })
  })

  it("treats an expired lease as not held", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: "w", leaseExpiresAt: new Date(T0.getTime() - 1) })] })
    expect(await run(h, { action: "jobs.cancel", jobId: "j1", confirm: true })).toEqual({ applied: true })
  })

  it("reports a cancel the store did not apply", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "succeeded" })] })
    expect(await run(h, { action: "jobs.cancel", jobId: "j1", confirm: true })).toEqual({ applied: false, reason: "INVALID_STATE", status: "succeeded" })
  })
})

describe("prune", () => {
  it("runs the retention prune in bounded batches under the confirmed window", async () => {
    const h = harness()
    h.jobs.retention.prune.mockResolvedValueOnce({ deleted: 2 }).mockResolvedValueOnce({ deleted: 1 })
    const result = await run(h, { action: "jobs.prune", olderThanMs: 7 * 86_400_000, limit: 2, maxBatches: 5, confirm: true }) as AdminPruneResult
    expect(result).toMatchObject({ target: "jobs", deleted: 3, batches: 2, moreRemaining: false, stoppedBy: "drained" })
    expect(h.jobs.retention.prune).toHaveBeenNthCalledWith(1, { completedTtlMs: 7 * 86_400_000, limit: 2 }, expect.objectContaining({ signal: expect.anything(), deadline: expect.anything() }))
    expect(h.audits[0]).toMatchObject({ action: "admin.jobs.prune", resourceType: "job", resourceId: "retention:jobs.prune" })
  })

  it("stops at the batch bound and says more remains", async () => {
    const h = harness()
    h.jobs.retention.prune.mockResolvedValue({ deleted: 2 })
    const result = await run(h, { action: "jobs.prune", olderThanMs: 2 * 86_400_000, limit: 2, maxBatches: 3, confirm: true }) as AdminPruneResult
    expect(result).toMatchObject({ deleted: 6, batches: 3, moreRemaining: true, stoppedBy: "batches" })
  })

  it("refuses a window the port's own rules reject, before deleting anything", async () => {
    const h = harness()
    await expect(run(h, { action: "jobs.prune", olderThanMs: 1000, confirm: true })).rejects.toBeInstanceOf(ValidationError)
    expect(h.jobs.retention.prune).not.toHaveBeenCalled()
  })

  it("refuses without confirmation", async () => {
    const h = harness()
    await expect(run(h, { action: "outbox.prune", publishedTtlMs: 86_400_000 })).rejects.toBeInstanceOf(ValidationError)
    expect(h.outbox.retention.prune).not.toHaveBeenCalled()
  })

  it("reports a failing batch as an error result, with what was deleted before it", async () => {
    const h = harness()
    h.outbox.retention.prune.mockResolvedValueOnce({ deleted: 2 }).mockRejectedValueOnce(new Error("connection lost"))
    const result = await run(h, { action: "outbox.prune", publishedTtlMs: 86_400_000, limit: 2, confirm: true }) as AdminPruneResult
    expect(result).toMatchObject({ target: "outbox", deleted: 2, stoppedBy: "error", error: "connection lost" })
    // Each batch is its own operation with its own audit record: the first committed, the second failed after it.
    expect(h.audits.map((record) => record.newValue)).toMatchObject([{ deleted: 2, stoppedBy: "batches" }, { deleted: 0, stoppedBy: "error" }])
  })

  it("does not audit a prune that deleted nothing as a change but still records the run", async () => {
    const h = harness()
    const result = await run(h, { action: "workflows.prune-signals", olderThanMs: 86_400_000, confirm: true }) as AdminPruneResult
    expect(result).toMatchObject({ deleted: 0, stoppedBy: "drained" })
    expect(h.audits).toHaveLength(1)
  })

  it("prunes job progress, workflow signals, delivery records and the outbox table through their own ports", async () => {
    const h = harness()
    h.outbox.tableRetention.prune.mockResolvedValueOnce({ deleted: 1, undelivered: 4 }).mockResolvedValueOnce({ deleted: 0, undelivered: 0 })
    expect(await run(h, { action: "jobs.prune-progress", confirm: true })).toMatchObject({ target: "job-progress" })
    expect(await run(h, { action: "workflows.prune-signals", olderThanMs: 86_400_000, confirm: true })).toMatchObject({ target: "workflow-signals" })
    expect(await run(h, { action: "outbox.prune-table", olderThanMs: 3_600_000, limit: 1, confirm: true })).toMatchObject({ target: "outbox-table", deleted: 1, undelivered: 4 })
    expect(h.jobs.progressRetention.prune).toHaveBeenCalledTimes(1)
    expect(h.workflows.signalRetention.prune).toHaveBeenCalledTimes(1)
  })

  it("stops between batches when the run is cancelled, and nothing it deleted is kept", async () => {
    const h = harness()
    const controller = new AbortController()
    h.jobs.retention.prune.mockImplementation(async () => { controller.abort(); return { deleted: 2 } })
    // The pipeline refuses to commit a cancelled run: its transaction rolls back with the audit record, so no half-run is reported as done.
    const error = await run(h, { action: "jobs.prune", olderThanMs: 2 * 86_400_000, limit: 2, confirm: true }, { signal: controller.signal }).catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(OperationCommittedEffectError)
    expect(error).toBeInstanceOf(CancelledError)
    expect(h.jobs.retention.prune).toHaveBeenCalledTimes(1)
    expect(h.audits).toHaveLength(0)
  })
})

describe("workflows", () => {
  const stuck = () => workflow("w-stuck", { status: "compensation_failed", outcome: "failed", compensationStack: ["undo"], revision: 4 })

  it("lists with filters and, for a tenant operator, only its own tenant", async () => {
    const h = harness({ scope: tenant, workflowSeed: [workflow("a"), workflow("b", { executionScope: { kind: "tenant", tenantId: "t2" } }), workflow("c", { status: "failed" })] })
    const page = await run(h, { action: "workflows.list" }) as AdminPage<{ id: string }>
    expect(page.rows.map((row) => row.id)).toEqual(["a", "c"])
    const failed = await run(h, { action: "workflows.list", status: "failed" }) as AdminPage<{ id: string }>
    expect(failed.rows.map((row) => row.id)).toEqual(["c"])
    await expect(run(h, { action: "workflows.list", scope: { kind: "tenant", tenantId: "t2" } })).rejects.toBeInstanceOf(ForbiddenError)
  })

  it("lets a platform operator filter any scope", async () => {
    const h = harness({ workflowSeed: [workflow("a"), workflow("b", { executionScope: { kind: "tenant", tenantId: "t2" } })] })
    const page = await run(h, { action: "workflows.list", scope: { kind: "tenant", tenantId: "t2" } }) as AdminPage<{ id: string }>
    expect(page.rows.map((row) => row.id)).toEqual(["b"])
  })

  it("hides an instance of another tenant", async () => {
    const h = harness({ scope: tenant, workflowSeed: [workflow("b", { executionScope: { kind: "tenant", tenantId: "t2" } })] })
    await expect(run(h, { action: "workflows.get", instanceId: "b" })).rejects.toBeInstanceOf(NotFoundError)
    await expect(run(h, { action: "workflows.cancel", instanceId: "b", confirm: true })).rejects.toBeInstanceOf(NotFoundError)
    await expect(run(h, { action: "workflows.retry", instanceId: "b", confirm: true })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.workflows.store.cancel).not.toHaveBeenCalled()
  })

  it("shows variables only on request and no lease secrets", async () => {
    const h = harness({ workflowSeed: [workflow("a", { claimToken: "tok-9", leaseOwner: "w" })] })
    const plain = await run(h, { action: "workflows.get", instanceId: "a" }) as unknown as Record<string, unknown>
    expect(plain).not.toHaveProperty("variables")
    expect(JSON.stringify(plain)).not.toContain("tok-9")
    expect(await run(h, { action: "workflows.get", instanceId: "a", includeVariables: true })).toMatchObject({ variables: { amount: 1 } })
  })

  it("retries the compensation of a stuck instance", async () => {
    const h = harness({ workflowSeed: [stuck()] })
    expect(await run(h, { action: "workflows.retry", instanceId: "w-stuck", confirm: true })).toEqual({ applied: true })
    expect(h.workflows.instances.get("w-stuck")).toMatchObject({ status: "compensating", stepAttempt: 0, outcome: null, revision: 5 })
    expect(h.audits[0]).toMatchObject({ action: "admin.workflows.retry", resourceType: "workflow", resourceId: "w-stuck" })
  })

  it("does not retry an instance that is not stuck", async () => {
    const h = harness({ workflowSeed: [workflow("a", { status: "succeeded", outcome: "succeeded" })] })
    expect(await run(h, { action: "workflows.retry", instanceId: "a", confirm: true })).toEqual({ applied: false, reason: "INVALID_STATE", status: "succeeded" })
  })

  it("cancels a live instance and reports one that cannot be cancelled", async () => {
    const h = harness({ workflowSeed: [workflow("a"), workflow("b", { status: "succeeded", outcome: "succeeded" })] })
    expect(await run(h, { action: "workflows.cancel", instanceId: "a", confirm: true })).toEqual({ applied: true })
    expect(await run(h, { action: "workflows.cancel", instanceId: "b", confirm: true })).toEqual({ applied: false, reason: "INVALID_STATE", status: "succeeded" })
  })
})

describe("outbox", () => {
  const platformScopeId = encodeExecutionScopeId({ kind: "platform", platformKey: "default" })
  const tenantScopeId = encodeExecutionScopeId(tenant)

  it("lists deliveries by state and returns the payload only on request", async () => {
    const h = harness({ outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" }), delivery("m2", { kind: "platform", platformKey: "default" }, { state: "published", attempt: 1 })] })
    const page = await run(h, { action: "outbox.list", state: "dead_lettered" }) as AdminPage<{ messageId: string }>
    expect(page.rows.map((row) => row.messageId)).toEqual(["m1"])
    expect(page.rows[0]).not.toHaveProperty("payload")
    const withPayload = await run(h, { action: "outbox.get", messageId: "m1", scopeId: platformScopeId, includePayload: true })
    expect(withPayload).toMatchObject({ payload: { n: 1 }, state: "dead_lettered", lastFailure: { code: "PUBLISH_FAILED" } })
  })

  it("scopes a tenant operator to its own deliveries", async () => {
    const h = harness({ scope: tenant, outboxSeed: [delivery("m1", tenant), delivery("m2", { kind: "tenant", tenantId: "t2" })] })
    const page = await run(h, { action: "outbox.list" }) as AdminPage<{ messageId: string }>
    expect(page.rows.map((row) => row.messageId)).toEqual(["m1"])
    expect(h.outbox.admin.list).toHaveBeenCalledWith(expect.objectContaining({ scopeId: tenantScopeId }), expect.anything())
    await expect(run(h, { action: "outbox.list", scopeId: platformScopeId })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(run(h, { action: "outbox.get", messageId: "m2", scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t2" }) })).rejects.toBeInstanceOf(NotFoundError)
    await expect(run(h, { action: "outbox.retry", messageId: "m2", scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t2" }), confirm: true })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.outbox.admin.requeue).not.toHaveBeenCalled()
  })

  it("requeues a dead-lettered delivery and refuses any other state", async () => {
    const h = harness({ outboxSeed: [delivery("dead", { kind: "platform", platformKey: "default" }), delivery("live", { kind: "platform", platformKey: "default" }, { state: "claimed", attempt: 1, claim: { token: "t", owner: "w", claimedAt: T0.toISOString(), leaseExpiresAt: T0.toISOString() } })] })
    expect(await run(h, { action: "outbox.retry", messageId: "dead", scopeId: platformScopeId, confirm: true })).toEqual({ applied: true })
    expect([...h.outbox.records.values()].find((entry) => entry.envelope.messageId === "dead")).toMatchObject({ state: "pending", attempt: 0, claim: null })
    expect(await run(h, { action: "outbox.retry", messageId: "live", scopeId: platformScopeId, confirm: true })).toEqual({ applied: false, reason: "INVALID_STATE", status: "claimed" })
    await expect(run(h, { action: "outbox.retry", messageId: "ghost", scopeId: platformScopeId, confirm: true })).rejects.toBeInstanceOf(NotFoundError)
  })
})

describe("authorization", () => {
  it("runs nothing the authorizer denies, for any action, and audits nothing", async () => {
    const h = harness({ authorize: () => ({ allowed: false, reason: "not an operator" }), jobSeed: [job("j1", { status: "dead_letter" })], workflowSeed: [workflow("w1")], outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" })] })
    const actions: Record<string, unknown>[] = [
      { action: "jobs.list" }, { action: "jobs.get", jobId: "j1" }, { action: "jobs.retry", jobId: "j1", confirm: true }, { action: "jobs.cancel", jobId: "j1", confirm: true },
      { action: "jobs.prune", olderThanMs: 86_400_000, confirm: true }, { action: "jobs.prune-progress", confirm: true },
      { action: "workflows.list" }, { action: "workflows.get", instanceId: "w1" }, { action: "workflows.retry", instanceId: "w1", confirm: true }, { action: "workflows.cancel", instanceId: "w1", confirm: true },
      { action: "workflows.prune-signals", olderThanMs: 86_400_000, confirm: true },
      { action: "outbox.list" }, { action: "outbox.get", messageId: "m1", scopeId: encodeExecutionScopeId({ kind: "platform", platformKey: "default" }) },
      { action: "outbox.retry", messageId: "m1", scopeId: encodeExecutionScopeId({ kind: "platform", platformKey: "default" }), confirm: true },
      { action: "outbox.prune", publishedTtlMs: 86_400_000, confirm: true }, { action: "outbox.prune-table", olderThanMs: 3_600_000, confirm: true },
    ]
    expect(actions).toHaveLength(16)
    for (const action of actions) {
      await expect(run(h, action), String(action.action)).rejects.toBeInstanceOf(ForbiddenError)
    }
    for (const spy of [h.jobs.store.getById, h.jobs.store.cancel, h.jobs.admin.list, h.jobs.admin.requeue, h.jobs.retention.prune, h.jobs.progressRetention.prune, h.workflows.store.get, h.workflows.store.cancel, h.workflows.admin.list, h.workflows.admin.reopenCompensation, h.workflows.signalRetention.prune, h.outbox.store.get, h.outbox.admin.list, h.outbox.admin.requeue, h.outbox.retention.prune, h.outbox.tableRetention.prune]) expect(spy).not.toHaveBeenCalled()
    expect(h.audits).toHaveLength(0)
  })

  it("hands the authorizer the validated action and the operator's request", async () => {
    const seen: AdminAction[] = []
    const h = harness({ authorize: ({ action, operation }) => { seen.push(action); expect(operation.request!.identity.actor.id).toBe("operator-1"); return allowAll({ action, operation }) }, jobSeed: [job("j1")] })
    await run(h, { action: "jobs.get", jobId: "j1" })
    expect(seen).toEqual([{ action: "jobs.get", jobId: "j1" }])
  })

  it("refuses an allowed mutation that carries no plan (strict mutation authority)", async () => {
    const h = harness({ authorize: () => ({ allowed: true }), jobSeed: [job("j1", { status: "failed" })] })
    await expect(run(h, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(ForbiddenError)
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
  })

  it("refuses a forged, spread or JSON-copied plan and applies nothing", async () => {
    const { createUnrestrictedMutationPlan } = await import("../../security")
    const real = createUnrestrictedMutationPlan({ identity: { actor: principal(), subject: principal() }, scope: { kind: "platform", platformKey: "default" }, writableFields: new Set() })
    for (const forged of [{ ...real }, JSON.parse(JSON.stringify(real)) as never, Object.freeze({ ...real }), {} as never]) {
      const h = harness({ authorize: () => ({ allowed: true, plan: forged }), jobSeed: [job("j1", { status: "failed" })] })
      await expect(run(h, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(Error)
      expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
    }
  })

  it("lets a restricted plan hide fields of a read", async () => {
    const { createAuthorizedExecutionPlan } = await import("../../security")
    const h = harness({
      authorize: ({ operation }) => ({ allowed: true, plan: createAuthorizedExecutionPlan({ identity: operation.request!.identity, scope: operation.request!.scope, action: "ops.read", operationKind: "read", readableFields: new Set(["id", "status"]), writableFields: new Set(), obligations: [], dynamicFacts: [], policy: { key: "p", version: 1, digest: "d" } }) }),
      jobSeed: [job("j1", { lastError: "boom" })],
    })
    expect(await run(h, { action: "jobs.get", jobId: "j1" })).toEqual({ id: "j1", status: "pending" })
    const page = await run(h, { action: "jobs.list" }) as AdminPage<JobView>
    expect(page.rows).toEqual([{ id: "j1", status: "pending" }])
    expect(page.pageInfo.limit).toBe(50)
  })

  it("resolves the operator for exactly one route per action and never reuses a request", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    await run(h, { action: "jobs.get", jobId: "j1" })
    await run(h, { action: "jobs.list" })
    expect(h.operators.map((operator) => operator.route)).toEqual([
      { routeKey: "xonava.admin.jobs.get", operationKey: "xonava.admin.jobs.get", definitionVersion: 1 },
      { routeKey: "xonava.admin.jobs.list", operationKey: "xonava.admin.jobs.list", definitionVersion: 1 },
    ])
    expect(new Set(h.operators.map((operator) => operator.requestId)).size).toBe(2)
  })

  it("refuses an operator request bound to another operation", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    const config = { ...h.config, operator: (request: Parameters<typeof h.config.operator>[0]) => ({ ...(h.config.operator(request) as object), route: { routeKey: "other", operationKey: "other", definitionVersion: 1 } }) as never }
    await expect(createAdminRunner(config).run({ action: "jobs.get", jobId: "j1" })).rejects.toBeInstanceOf(Error)
    expect(h.jobs.store.getById).not.toHaveBeenCalled()
  })

  it("refuses an incomplete operator request", async () => {
    const h = harness()
    const config = { ...h.config, operator: () => ({ requestId: "r" }) as never }
    await expect(createAdminRunner(config).run({ action: "jobs.list" })).rejects.toBeInstanceOf(ConfigurationError)
  })
})

describe("audit", () => {
  it("refuses a mutation when the environment has no audit sink, and applies nothing", async () => {
    const h = harness({ auditSink: false, jobSeed: [job("j1", { status: "failed" })] })
    await expect(run(h, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow('Audit "admin.jobs.retry" refused: no transactional audit sink is bound, so the entry could not commit with the change. Fix: bind a transactional audit sink factory when composing the runtime.')
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
  })

  it("serves reads without an audit sink", async () => {
    const h = harness({ auditSink: false, jobSeed: [job("j1")] })
    await expect(run(h, { action: "jobs.get", jobId: "j1" })).resolves.toMatchObject({ id: "j1" })
  })

  it("fails the action when its audit record cannot be written, as a plain failure of the whole transaction", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    const config = { ...h.config, environment: { ...h.config.environment, auditSinkFactory: { create: () => ({ write: async () => { throw new Error("audit store down") } }) } } } as typeof h.config
    const error = await createAdminRunner(config).run({ action: "jobs.retry", jobId: "j1", confirm: true }).catch((e: unknown) => e)
    // The adapters' transaction rolls the store write back with the audit write; it is never reported as a committed effect.
    expect(error).not.toBeInstanceOf(OperationCommittedEffectError)
    expect((error as Error).message).toBe("audit store down")
  })

  it("refuses a mutation on a provider without interactive transactions instead of running it unaudited", async () => {
    const h = harness({ semantic: true, jobSeed: [job("j1", { status: "dead_letter" })] })
    await expect(run(h, { action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow("Operation xonava.admin.jobs.retry requires interactive transactions.")
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
    expect(h.jobs.jobs.get("j1")!.status).toBe("dead_letter")
    expect(h.audits).toHaveLength(0)
    // A read needs no transaction.
    await expect(run(h, { action: "jobs.get", jobId: "j1" })).resolves.toMatchObject({ id: "j1" })
  })

  it("refuses a change through ports that do not join the operation's transaction, and still serves reads", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "dead_letter" })], workflowSeed: [workflow("w1", { status: "compensation_failed", compensationStack: ["a"] as never })] })
    const config = { ...h.config, jobs: patched(h.config.jobs, {}, false), workflows: patched(h.config.workflows, {}, false), outbox: patched(h.config.outbox, {}, false) } as typeof h.config
    const runner = createAdminRunner(config)
    await expect(runner.run({ action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toThrow("The job ports of this operations config do not join the operation's transaction, so jobs.retry could not commit atomically with its audit record; it is refused. Fix: bind the stores to the operation's persistence (see the adapter's operation binding).")
    await expect(runner.run({ action: "workflows.cancel", instanceId: "w1", confirm: true })).rejects.toThrow("The workflow ports of this operations config do not join")
    await expect(runner.run({ action: "outbox.prune", publishedTtlMs: 86_400_000, confirm: true })).rejects.toThrow("The outbox ports of this operations config do not join")
    await expect(runner.run({ action: "jobs.retry", jobId: "j1", confirm: true })).rejects.toBeInstanceOf(ConfigurationError)
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
    expect(h.audits).toHaveLength(0)
    await expect(runner.run({ action: "jobs.get", jobId: "j1" })).resolves.toMatchObject({ id: "j1" })
    await expect(runner.run({ action: "workflows.get", instanceId: "w1" })).resolves.toMatchObject({ id: "w1" })
  })

  it("binds the ports of a change to the operation's own persistence and those of a read to the environment's", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "dead_letter" })] })
    const seen: unknown[] = []
    const ports = h.config.jobs!.bind(undefined as never)
    const config = { ...h.config, jobs: { joinsOperationTransaction: true, bind: (persistence: unknown) => { seen.push(persistence); return ports } } } as typeof h.config
    await createAdminRunner(config).run({ action: "jobs.get", jobId: "j1" })
    await createAdminRunner(config).run({ action: "jobs.retry", jobId: "j1", confirm: true })
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(h.config.environment.persistence)
    expect(seen[1]).not.toBe(h.config.environment.persistence)
    expect(typeof (seen[1] as { runInTransaction?: unknown }).runInTransaction).toBe("function")
  })

})

describe("cancellation and deadlines", () => {
  it("fails an already-cancelled run before any port is touched", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    const controller = new AbortController()
    controller.abort()
    await expect(run(h, { action: "jobs.get", jobId: "j1" }, { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError)
    expect(h.jobs.store.getById).not.toHaveBeenCalled()
  })

  it("fails a run whose deadline has passed before its I/O starts", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    h.jobs.store.getById.mockImplementation(async () => { throw new Error("must not run") })
    const config = { ...h.config, environment: { ...h.config.environment, services: { ...h.config.environment.services, clock: { now: (() => { let calls = 0; return () => new Date(T0.getTime() + (calls++ > 3 ? 120_000 : 0)) })() } } } } as typeof h.config
    const error = await createAdminRunner(config).run({ action: "jobs.get", jobId: "j1" }, { timeoutMs: 1000 }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TimeoutError)
  })

  it("hands the operator the run's signal and deadline", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    const controller = new AbortController()
    await run(h, { action: "jobs.get", jobId: "j1" }, { signal: controller.signal, timeoutMs: 5000 })
    expect(h.operators[0]!.signal).toBe(controller.signal)
    expect(h.operators[0]!.deadline).toBe(new Date(T0.getTime() + 5000).toISOString())
  })

  it("rejects an invalid timeout", async () => {
    const h = harness()
    await expect(run(h, { action: "jobs.list" }, { timeoutMs: 0 })).rejects.toBeInstanceOf(ValidationError)
  })

  it("passes the run's signal and deadline to every port call", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    await run(h, { action: "jobs.retry", jobId: "j1", confirm: true })
    for (const spy of [h.jobs.store.getById, h.jobs.admin.requeue] as { mock: { calls: unknown[][] } }[]) {
      const args = spy.mock.calls[0]![0] as { io?: { signal?: AbortSignal; deadline?: unknown } }
      expect(args.io?.signal).toBeInstanceOf(AbortSignal)
      expect(args.io?.deadline).toBeDefined()
    }
  })
})

describe("ports", () => {
  it("refuses an action whose ports the config does not expose", async () => {
    const h = harness()
    const { jobs: _jobs, ...rest } = h.config
    const runner = createAdminRunner(rest as typeof h.config)
    await expect(runner.run({ action: "jobs.list" })).rejects.toBeInstanceOf(ConfigurationError)
    expect(h.operators).toHaveLength(0)
  })

  it("refuses a prune whose retention port is absent", async () => {
    const h = harness()
    const config = { ...h.config, jobs: bound({ store: h.jobs.store, admin: h.jobs.admin }) } as typeof h.config
    await expect(createAdminRunner(config).run({ action: "jobs.prune", olderThanMs: 86_400_000, confirm: true })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(createAdminRunner(config).run({ action: "jobs.prune-progress", confirm: true })).rejects.toBeInstanceOf(ConfigurationError)
  })
})

describe("workflows.get children", () => {
  it("shows the children read through the child port, keyed and without secrets", async () => {
    const h = harness({ workflowSeed: [workflow("p"), workflow("c", { parentId: "p", childKey: "k1", depth: 1 } as never)] })
    ;Object.assign(h.workflows.store, { supportsChildWorkflows: true }) as unknown as Record<string, unknown>
    ;(h.workflows.store as unknown as Record<string, unknown>).listChildren = vi.fn(async (parentId: string, limit: number) => [...h.workflows.instances.values()].filter((entry) => entry.parentId === parentId).slice(0, limit))
    const view = await run(h, { action: "workflows.get", instanceId: "p" }) as unknown as { children: Array<{ id: string; key: string; status: string }> }
    expect(view.children).toEqual([{ id: "c", key: "k1", status: "waiting", outcome: null }])
    expect((h.workflows.store as unknown as { listChildren: ReturnType<typeof vi.fn> }).listChildren).toHaveBeenCalledWith("p", 1000, expect.anything())
  })

  it("omits the children when the store has no child port, and a child without a key shows an empty key", async () => {
    const h = harness({ workflowSeed: [workflow("p")] })
    expect(await run(h, { action: "workflows.get", instanceId: "p" })).not.toHaveProperty("children")
    const h2 = harness({ workflowSeed: [workflow("p"), workflow("c", { parentId: "p", depth: 1 } as never)] })
    ;Object.assign(h2.workflows.store, { supportsChildWorkflows: true })
    ;(h2.workflows.store as unknown as Record<string, unknown>).listChildren = async () => [h2.workflows.instances.get("c")!]
    const view = await run(h2, { action: "workflows.get", instanceId: "p" }) as unknown as { children: Array<{ key: string }> }
    expect(view.children[0]!.key).toBe("")
  })
})
