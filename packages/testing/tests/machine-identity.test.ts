import { describe, expect, it } from "vitest"
import { createJobRegistry, dispatchDueJobs, type StoredJob } from "@xonava/core/execution"
import { createDurableExecutionAuthority, decodeDurableExecutionAuthority, encodeDurableExecutionAuthority } from "@xonava/core/security"
import { createReservingMemoryJobStore } from "./memoryJobStores.js"
import { createMachineIdentity } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"
import { createInMemoryMachineIdentityStore, machineIdentityRequest, runMachineIdentityContractTests } from "../src/index.js"

let store = createInMemoryMachineIdentityStore()
runMachineIdentityContractTests("in-memory", {
  store: () => store,
  reset: async () => { store = createInMemoryMachineIdentityStore() },
  dump: async () => [store.provider.rows("xonavaServiceAccount"), store.provider.rows("xonavaApiKey"), store.provider.rows("xonavaMachineClaim"), store.provider.committed()],
})

describe("work enqueued by a key", () => {
  const registry = (ran: string[]) => {
    const jobs = createJobRegistry()
    jobs.register({ type: "export", version: 1, scope: "tenant", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute: async (execution) => { ran.push(execution.jobId); return { success: true } } })
    return jobs
  }

  it("runs while the key is live and never after it is revoked", async () => {
    for (const revoke of [false, true]) {
      const memory = createInMemoryMachineIdentityStore()
      const identity = createMachineIdentity({ store: memory, environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() }, authorize: () => true, scopes: { operations: ["export.start"], entities: {} } })
      const tenant = { kind: "tenant", tenantId: "t1" } as const
      const admin = machineIdentityRequest({ actor: { id: "admin", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00Z" } }, subject: { id: "admin", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00Z" } } }, tenant)
      const account = await identity.createAccount(admin, { name: "exporter", owner: "o" })
      const issued = await identity.createKey(admin, { accountId: account.id, scopes: ["operation:export.start"] })
      const caller = await identity.authenticate(issued.secret!.reveal())
      const request = machineIdentityRequest(caller.identity, caller.scope, "export.start")
      const jobStore = createReservingMemoryJobStore()
      const authority = createDurableExecutionAuthority({ from: { request }, causation: { kind: "operation", operationId: "op-1" }, basis: { kind: "grant" }, definitionVersion: 1 })
      const requester = { scope: "tenant", tenantId: "t1", actorId: "worker" } as const
      // The in-memory job store drops the authority column; keep it as a database would, encoded and decoded.
      const column = encodeDurableExecutionAuthority(authority)
      const stored = (job: StoredJob): StoredJob => ({ ...job, authority: decodeDurableExecutionAuthority(column) })
      const { claimDue, start } = jobStore
      jobStore.claimDue = async (args) => (await claimDue(args)).map(stored)
      jobStore.start = async (args) => { const result = await start!(args); return result.applied && result.job ? { ...result, job: stored(result.job) } : result }
      await jobStore.enqueue({ requester, authority, job: { executionScope: tenant, jobType: "export", jobVersion: 1, payload: {}, runAt: new Date(0), idempotencyKey: "j-1" } as never })
      if (revoke) await identity.revokeKey(admin, { keyId: issued.key.keyId })
      const ran: string[] = []
      jobStore.advance(1000)
      await dispatchDueJobs({ store: jobStore, registry: registry(ran), workerId: "w", leaseDurationMs: 30_000, claimLimit: 10, requester, authorityRevalidator: identity.authorityRevalidator(), clock: { now: () => new Date(1000) } } as never)
      expect(ran).toHaveLength(revoke ? 0 : 1)
    }
  })
})
