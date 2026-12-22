import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { ForbiddenError, ValidationError } from "../../domain"
import type { JobRequester } from "../../execution/types"
import { createAdminRunner, parseAdminAction } from ".."
import { harness, job } from "./adminFixtures"

/**
 * A fair claim by a `system` requester reaches every tenant's jobs (threat TM20). Request input can name the system scope to the admin job
 * actions, so what keeps a request from such a claim is that no request path claims at all and no request input carries the reach.
 */
const JOB_ACTIONS = [
  { action: "jobs.list" }, { action: "jobs.get", jobId: "j1" }, { action: "jobs.retry", jobId: "j1", confirm: true }, { action: "jobs.cancel", jobId: "j1", confirm: true },
]
const system = { kind: "system" } as const

describe("request input and the claim reach", () => {
  it("never gives a tenant operator a system requester", async () => {
    const h = harness({ scope: { kind: "tenant", tenantId: "t1" }, jobSeed: [job("j1", { scope: "system" })] })
    for (const action of JOB_ACTIONS) await expect(createAdminRunner(h.config).run({ ...action, scope: system })).rejects.toBeInstanceOf(ForbiddenError)
    for (const call of [h.jobs.admin.list, h.jobs.admin.requeue, h.jobs.store.getById, h.jobs.store.cancel]) expect(call).not.toHaveBeenCalled()
  })

  it("never claims, even for an operator that may name the system scope", async () => {
    const h = harness({ jobSeed: [job("j1", { scope: "system", status: "dead_letter" })] })
    const claimDue = vi.fn(async () => [])
    Object.assign(h.jobs.store, { claimDue })
    for (const action of JOB_ACTIONS) await createAdminRunner(h.config).run({ ...action, scope: system }).catch(() => undefined)
    // The system requester exists here, and only reads and compare-and-set transitions receive it.
    const requesters = [vi.mocked(h.jobs.admin.list), vi.mocked(h.jobs.store.getById)].flatMap((call) => ((call as unknown as { mock: { calls: unknown[] } }).mock.calls as { requester: JobRequester }[][]).map(([args]) => args!.requester))
    expect(requesters.length).toBeGreaterThan(0)
    for (const requester of requesters) expect(requester).toEqual({ scope: "system" })
    expect(claimDue).not.toHaveBeenCalled()
  })

  it.each(["requester", "reach", "fairness", "workerId"])("refuses %s as a field of any job action", (field) => {
    for (const action of JOB_ACTIONS) expect(() => parseAdminAction({ ...action, [field]: "all-tenants" })).toThrow(ValidationError)
  })

  it("claims jobs from the dispatcher alone: no other shipped module calls claimDue", () => {
    const packages = join(import.meta.dirname, "../../../..")
    const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path)
      return entry.name.endsWith(".ts") ? [path] : []
    })
    const callers = ["core/src", "adapters/src"].flatMap((root) => sources(join(packages, root)))
      .filter((path) => /\.claimDue\(/.test(readFileSync(path, "utf8")))
      .map((path) => relative(packages, path)).sort()
    // workflowDispatcher.ts claims workflow instances, which have no requester and no fairness setting.
    expect(callers).toEqual(["core/src/execution/dispatcher.ts", "core/src/workflow/workflowDispatcher.ts"])
  })
})
