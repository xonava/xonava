import { expect, it } from "vitest"
import { newLegalHold, releaseFields, type GovernanceRequest, type GovernanceRequestStore, type LegalHoldStore, type SubjectKeyStore } from "@xonava/core/governance"

export interface GovernanceStores {
  readonly holds: LegalHoldStore
  readonly requests: GovernanceRequestStore
  readonly keys: SubjectKeyStore
}

/** The contract every governance store keeps. `stores` must be empty for tenants `c1` and `c2`. */
export function registerGovernanceStoreContract(stores: () => GovernanceStores): void {
  it("lists only a tenant's active holds, releases once, and never for another tenant", async () => {
    const store = stores().holds
    const at = new Date("2026-01-02T03:04:05.000Z")
    const release = (tenantId: string, id: string, reason: string) => store.release({ tenantId, id, ...releaseFields({ id, reason, actorId: "u1" }, at) })
    const placed = newLegalHold({ tenantId: "c1", target: { kind: "resource", entity: "order", id: "o1" }, reason: "case", actorId: "u1" }, 0, { id: "h1", at })
    await store.place(placed)
    expect((await store.active("c1")).map((hold) => hold.target)).toEqual([{ kind: "resource", entity: "order", id: "o1" }])
    expect(await store.active("c2")).toEqual([])
    expect(await release("c2", placed.id, "no")).toBeUndefined()
    expect(await store.shield("c1", async (active) => active.map((hold) => hold.id))).toEqual([placed.id])
    expect((await release("c1", placed.id, "done"))?.releaseReason).toBe("done")
    expect(await release("c1", placed.id, "again")).toBeUndefined()
    expect(await store.active("c1")).toEqual([])
  })

  it("moves a request forward only from the revision it was read at, within its tenant", async () => {
    const { requests } = stores()
    const at = new Date("2026-01-02T03:04:05.000Z")
    const request: GovernanceRequest = { id: "r1", tenantId: "c1", kind: "erasure", subjectType: "customer", subjectId: "s1", state: "requested", revision: 1, reason: "asked", requestedBy: "u1", progress: { step: 0 }, createdAt: at, updatedAt: at, expiresAt: null }
    await requests.insert(request)
    expect(await requests.get("c1", "r1")).toEqual(request)
    expect(await requests.get("c2", "r1")).toBeUndefined()
    await requests.insert({ ...request, id: "r2", subjectId: "s2" })
    expect((await requests.ofSubject("c1", "customer", "s1")).map((found) => found.id)).toEqual(["r1"])
    expect(await requests.ofSubject("c2", "customer", "s1")).toEqual([])
    expect(await requests.ofSubject("c1", "staff", "s1")).toEqual([])
    expect(await requests.update({ ...request, state: "running", revision: 2, progress: { step: 1 } })).toBe(true)
    expect(await requests.update({ ...request, state: "failed", revision: 2 })).toBe(false)
    expect(await requests.update({ ...request, tenantId: "c2", revision: 3 })).toBe(false)
    expect(await requests.get("c1", "r1")).toMatchObject({ state: "running", revision: 2, progress: { step: 1 } })
  })

  it("keeps the first key, and a destroyed key is never replaced", async () => {
    const { keys } = stores()
    const record = { tenantId: "c1", subjectType: "customer", subjectId: "s1", wrappedBy: "k1", wrapped: "a.b" }
    expect(await keys.create(record)).toEqual(record)
    expect(await keys.create({ ...record, wrapped: "c.d" })).toEqual(record)
    expect(await keys.get("c2", "customer", "s1")).toBeUndefined()
    await keys.destroy("c1", "customer", "s1")
    await keys.destroy("c1", "customer", "s1")
    await keys.destroy("c1", "customer", "never-used")
    const gone = { wrapped: null, wrappedBy: null }
    expect(await keys.create(record)).toMatchObject(gone)
    expect(await keys.create({ ...record, subjectId: "never-used" })).toMatchObject(gone)
  })
}
