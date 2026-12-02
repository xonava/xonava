import { describe, expect, it } from "vitest"
import { createDrizzlePgLeaseStore } from "../../drizzle-pg/drizzleLeaseStore"
import { createDrizzleD1LeaseStore } from "../../drizzle-d1/drizzleLeaseStore"
import type { LeaseResourceKey } from "@xonava/core/events"
import { FencedOutError } from "@xonava/core/domain"
import type { AtomicLeaseBackend, StoredLease } from "../fencedLeaseStore"

class Backend implements AtomicLeaseBackend {
  now = new Date("2026-09-11T00:00:00.000Z"); lease: StoredLease | null = null; token = 0; queue = Promise.resolve()
  transition<T>(_key: LeaseResourceKey, change: (current: StoredLease | null, backendNow: Date, freshToken: () => string) => { lease: StoredLease | null; result: T }): Promise<T> { const task = this.queue.then(() => { const out = change(this.lease, new Date(this.now), () => `claim-${++this.token}`); this.lease = out.lease; return out.result }); this.queue = task.then(() => undefined, () => undefined); return task }
  read() { return Promise.resolve({ lease: this.lease, backendNow: new Date(this.now) }) }
}
const resource: LeaseResourceKey = { namespace: "settlement", resourceId: "day-1", scopeId: "scope" as never }

describe.each([["PG", createDrizzlePgLeaseStore], ["D1", createDrizzleD1LeaseStore]] as const)("%s L1 lease conformance", (_name, factory) => {
  it("acquires once, renews with backend time, releases and fences stale ownership", async () => {
    const backend = new Backend(); const store = factory(backend); const lease = await store.acquire(resource, "worker-a", 1000)
    expect(lease).toMatchObject({ fencingToken: 1, owner: "worker-a", fence: { owner: "worker-a", token: "claim-1" } }); expect(await store.acquire(resource, "worker-b", 1000)).toBeNull()
    backend.now = new Date("2026-09-11T00:00:00.500Z"); expect((await store.renew(resource, lease!.fence, 1000)).expiresAt).toBe("2026-09-11T00:00:01.500Z")
    await expect(store.release(resource, { ...lease!.fence, token: "stale" })).rejects.toMatchObject({ code: "STALE_CLAIM" })
  })
  it("takes over expired leases with monotonic fencing and rejects old effects", async () => {
    const backend = new Backend(); const store = factory(backend); const first = await store.acquire(resource, "a", 100)
    backend.now = new Date("2026-09-11T00:00:00.100Z"); const second = await store.acquire(resource, "b", 100)
    expect(second).toMatchObject({ fencingToken: 2, fence: { owner: "b", token: "claim-2" } }); await expect(store.assertCurrent(resource, first!.fence)).rejects.toMatchObject({ code: "STALE_CLAIM" }); await store.release(resource, second!.fence); expect(backend.lease).toMatchObject({ fencingToken: 2, expiresAt: backend.now.toISOString() }); await expect(store.assertCurrent(resource, second!.fence)).rejects.toMatchObject({ code: "STALE_CLAIM" }); expect(await store.acquire(resource, "c", 100)).toMatchObject({ fencingToken: 3 })
  })
})

describe.each([["PG", createDrizzlePgLeaseStore], ["D1", createDrizzleD1LeaseStore]] as const)("%s lease fencing", (_name, factory) => {
  const other: LeaseResourceKey = { namespace: "settlement", resourceId: "day-2", scopeId: "scope" as never }
  it("refuses a fence granted for another resource, another owner or another token with FencedOutError", async () => {
    const store = factory(new Backend())
    const a = (await store.acquire(resource, "a", 1000))!
    const b = (await factory(new Backend()).acquire(other, "a", 1000))!
    expect(a.fence.resource).not.toBe(b.fence.resource)
    for (const refused of [store.assertCurrent(resource, b.fence), store.renew(resource, b.fence, 1000), store.release(resource, b.fence), store.assertCurrent(resource, { ...a.fence, owner: "z" }), store.assertCurrent(resource, { ...a.fence, token: "x" }), store.assertCurrent(resource, { ...a.fence, resource: "job:day-1" })]) {
      await expect(refused).rejects.toBeInstanceOf(FencedOutError)
    }
    await store.assertCurrent(resource, a.fence)
  })
})
