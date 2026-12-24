import { createJobRegistry, dispatchDueJobs } from "@xonava/core/execution"
import { createDrizzleD1Adapter, createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { getTableColumns } from "drizzle-orm"
import { authorityFor } from "../../integration/shared/executionAuthority"
import type { Flow } from "./explore"
import { httpOutcome, ITEM, ITEM_ID, itemWorld, items, tables, TENANT, type Commit, type Item } from "./itemWorld"

const COMMITS: readonly Commit[] = ["batch", "transaction"]
const nothing = () => Promise.resolve([])
const rateLimit = (route: string) => ({ rateLimit: { [route]: { max: 100, timeWindow: "1 minute", consistency: "atomic" } } })

const list: Flow = {
  name: "list",
  world: async (recorder) => {
    const world = await itemWorld(recorder, { entity: rateLimit("list") })
    await world.insertItem()
    await world.insertItem({ id: "00000000-0000-7000-8000-000000000002", owner: "locked" })
    return { act: async () => httpOutcome(await world.send("list", "/items")), state: nothing, crash: world.crash }
  },
}

/** Reads through the cache first, so a write that leaves the old answer behind is seen. */
const update = (commit: Commit): Flow => ({
  name: `update (${commit})`,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { commit, audit: { auditGuarantee: "atomic", required: true, includeValues: true } })
    await world.insertItem()
    await world.send("detail", `/items/${ITEM_ID}`)
    return {
      act: async () => httpOutcome(await world.send("update", `/items/${ITEM_ID}`, { method: "PATCH", headers: { "if-match": "1", "idempotency-key": "update-1" }, body: JSON.stringify({ name: "two" }) })),
      state: () => Promise.resolve([["work", world.committed()]]),
      crash: world.crash,
    }
  },
})

const WORKER = { scope: "tenant", tenantId: TENANT, actorId: "worker" } as const

const job: Flow = {
  name: "job",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    const raw = createDrizzleJobStore(createDrizzleD1Adapter(world.database.db as never).repository, { jobsTable: tables.jobs, executionsTable: tables.jobExecutions, executionHistory: "best_effort", columnMap: { jobs: getTableColumns(tables.jobs) as never, executions: getTableColumns(tables.jobExecutions) as never } })
    const scope = { kind: "tenant", tenantId: TENANT } as const
    const stored = await raw.enqueue({ requester: WORKER, job: { jobType: "items.make", jobVersion: 1, executionScope: scope, payload: {} }, authority: authorityFor(scope) } as never)
    const registry = createJobRegistry()
    registry.register({
      type: "items.make", version: 1, scope: "tenant", maxAttempts: 5, retryDelayMs: 1_000, retryBackoffMultiplier: 1, timeoutMs: 60_000, decodePayload: (input: unknown) => input as Record<string, unknown>,
      // Longer than a third of the lease, so the lease is renewed while it runs.
      execute: async () => {
        await new Promise((resolve) => { setTimeout(resolve, 20_000) })
        const repository = world.persistence.repository<Item, string>(ITEM)
        if (await repository.findById(ITEM_ID) === null) await repository.insert({ id: ITEM_ID, tenantId: TENANT, name: "made", owner: "amy", version: 1 })
        return { success: true }
      },
    } as never)
    const store = recorder.wrap(raw, { name: "jobs", ports: ["JobStore"] })
    return {
      act: async () => {
        await dispatchDueJobs({ store, registry, workerId: "worker-1", leaseDurationMs: 30_000, claimLimit: 1, requester: WORKER, telemetry: world.telemetry, metrics: world.metrics, tracing: world.tracing })
        const { status } = (await raw.getById({ id: stored.id, requester: WORKER }))!
        return { ok: status === "succeeded", answer: status }
      },
      state: async () => [["work", world.database.rows("SELECT * FROM items")], ["job", (await raw.getById({ id: stored.id, requester: WORKER }))!.status === "succeeded"]],
      crash: world.crash,
    }
  },
}
void items

export const flows: readonly Flow[] = [list, ...COMMITS.map(update), job]
