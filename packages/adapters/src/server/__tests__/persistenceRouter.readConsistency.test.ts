import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { isReadSourceSelection, type DatasourceCapabilities, type ReadSourceSelection, type SourceLagPort, type SourceLagReading } from "@xonava/core/persistence"
import { ReadConsistencyUnprovableError } from "@xonava/core/query"
import { TrustedPersistenceRouter, type PersistenceRouteBinding } from "../persistenceRouter"

const tenantScope = { kind: "tenant" as const, tenantId: "tenant-a" }
const otherScope = { kind: "tenant" as const, tenantId: "tenant-b" }
const providerFor = (name: string, scope = tenantScope) => ({ name, scope, scopeId: "x", dialect: "pg", capabilities: {}, repository: vi.fn() })
const primaryCaps: DatasourceCapabilities = { readConsistency: ["strong", "session", "eventual", "bounded-stale", "transaction"], writable: true, localTransactions: true }
const replicaCaps: DatasourceCapabilities = { readConsistency: ["eventual", "bounded-stale"], writable: false, localTransactions: false }
const NOW = 1_700_000_000_000
const lag = (reading: SourceLagReading): SourceLagPort => ({ readLag: vi.fn(async () => reading) })
const binding = (name: string, capabilities: DatasourceCapabilities, lagPort?: SourceLagPort): PersistenceRouteBinding => ({
  capabilities,
  resolve: vi.fn(async (request) => providerFor(name, request.scope as typeof tenantScope) as never),
  ...(lagPort ? { lag: lagPort } : {}),
})
const make = (replicaLagMs: number | "unknown" = 100) => {
  const bindings = {
    primary: binding("primary", primaryCaps),
    replica: binding("replica", replicaCaps, lag(replicaLagMs === "unknown" ? { kind: "unknown" } : { kind: "lag", lagMs: replicaLagMs, observedAtMs: NOW })),
  }
  return { bindings, router: new TrustedPersistenceRouter(bindings) }
}
const sources = ["primary", "replica"] as never
const route = (router: TrustedPersistenceRouter, consistency: never, extra: object = {}) => router.resolveRead({ scope: tenantScope, sources, consistency, now: () => NOW, ...extra })

describe("trusted persistence router: resolveRead", () => {
  it("chooses the replica that proves a bounded-stale read and the primary for strong", async () => {
    const { router } = make(100)
    const replica = await route(router, { class: "bounded-stale", maxLagMs: 500 } as never)
    expect((replica.provider as never as { name: string }).name).toBe("replica")
    expect(replica.selection).toMatchObject({ source: "replica", effective: "bounded-stale", lagMs: 100 })
    expect(isReadSourceSelection(replica.selection)).toBe(true)
    expect(((await route(router, "strong" as never)).provider as never as { name: string }).name).toBe("primary")
    expect(((await route(router, "eventual" as never)).provider as never as { name: string }).name).toBe("replica")
  })
  it("fails closed when the replica exceeds the bound, or its lag is unknown, unless the declaration allows the primary", async () => {
    const slow = make(10_000).router
    await expect(route(slow, { class: "bounded-stale", maxLagMs: 500 } as never)).rejects.toMatchObject({ reason: "lag-exceeded" })
    const unknown = make("unknown").router
    await expect(route(unknown, { class: "bounded-stale", maxLagMs: 500 } as never)).rejects.toMatchObject({ reason: "lag-unknown" })
    const fallback = await route(slow, { class: "bounded-stale", maxLagMs: 500, fallbackToPrimary: true } as never)
    expect(fallback.selection).toMatchObject({ source: "primary", fellBackToPrimary: true })
    expect((fallback.provider as never as { name: string }).name).toBe("primary")
  })
  it("refuses transaction without a transaction and promotes everything inside one", async () => {
    const { router, bindings } = make(0)
    await expect(route(router, "transaction" as never)).rejects.toMatchObject({ reason: "no-transaction" })
    for (const consistency of ["eventual", "strong", { class: "bounded-stale", maxLagMs: 9_999 }]) {
      const routed = await route(router, consistency as never, { transaction: { source: "primary" } })
      expect(routed.selection).toMatchObject({ source: "primary", effective: "transaction", promoted: true })
    }
    // The replica is never even asked for its lag inside a transaction.
    expect(bindings.replica.lag!.readLag).not.toHaveBeenCalled()
    expect(bindings.replica.resolve).not.toHaveBeenCalled()
  })
  it("refuses a transaction whose source is a replica or not a candidate", async () => {
    const { router } = make(0)
    await expect(route(router, "eventual" as never, { transaction: { source: "replica" } })).rejects.toMatchObject({ reason: "transaction-source-unavailable" })
    await expect(route(router, "eventual" as never, { transaction: { source: "elsewhere" } })).rejects.toMatchObject({ reason: "transaction-source-unavailable" })
  })
  it("rejects unregistered sources, and a lag-less replica that claims bounded-stale at construction", async () => {
    const { router } = make()
    await expect(router.resolveRead({ scope: tenantScope, sources: ["primary", "ghost"] as never, consistency: "strong" })).rejects.toThrow(/not registered/)
    expect(() => new TrustedPersistenceRouter({ replica: binding("replica", replicaCaps) })).toThrow(/misconfigured.*lag port/)
    expect(() => new TrustedPersistenceRouter({ replica: binding("replica", { ...replicaCaps, readConsistency: ["strong"] }) })).toThrow(/misconfigured.*replica cannot prove strong/)
  })
  it("keeps the scope check on the resolved provider", async () => {
    const wrong = { primary: { capabilities: primaryCaps, resolve: async () => providerFor("primary", otherScope) as never } }
    await expect(new TrustedPersistenceRouter(wrong).resolveRead({ scope: tenantScope, sources: ["primary"] as never, consistency: "strong" })).rejects.toThrow(/different execution scope/)
  })
})

describe("trusted persistence router: bypass attempts", () => {
  it("refuses transaction and bounded-stale through the plain resolve path", async () => {
    const { router } = make()
    for (const consistency of ["transaction", "bounded-stale"] as const) {
      await expect(router.resolve({ source: "primary" as never, scope: tenantScope, access: "read", consistency })).rejects.toBeInstanceOf(ReadConsistencyUnprovableError)
      await expect(router.resolve({ source: "replica" as never, scope: tenantScope, access: "read", consistency })).rejects.toBeInstanceOf(ReadConsistencyUnprovableError)
    }
    await expect(router.resolve({ source: "replica" as never, scope: tenantScope, access: "read", consistency: "strong" })).rejects.toThrow(/does not prove strong/)
    await expect(router.resolve({ source: "primary" as never, scope: tenantScope, access: "read", consistency: "strong" })).resolves.toBeDefined()
  })
  it("accepts only a selection issued by core: a literal, spread copy, JSON round trip or cast is refused", async () => {
    const { router, bindings } = make()
    const issued = (await route(router, { class: "bounded-stale", maxLagMs: 500 } as never)).selection
    const forged: ReadSourceSelection[] = [
      { source: "replica", requested: "strong", effective: "strong", topology: "primary", promoted: false, fellBackToPrimary: false, selectedAtMs: NOW } as never,
      { ...issued },
      JSON.parse(JSON.stringify(issued)),
      Object.create(issued),
      { source: "replica", effective: "bounded-stale" } as unknown as ReadSourceSelection,
    ]
    const resolveCalls = (bindings.replica.resolve as ReturnType<typeof vi.fn>).mock.calls.length
    for (const selection of forged) {
      await expect(router.resolveSelected(selection, tenantScope, () => NOW)).rejects.toThrow(/not issued by core/)
    }
    expect((bindings.replica.resolve as ReturnType<typeof vi.fn>).mock.calls.length).toBe(resolveCalls)
    await expect(router.resolveSelected(issued, tenantScope, () => NOW)).resolves.toBeDefined()
  })
  it("a replica selection stops proving its bound once it expires", async () => {
    const { router } = make(100)
    const { selection } = await route(router, { class: "bounded-stale", maxLagMs: 500 } as never)
    expect(selection.expiresAtMs).toBe(NOW + 400)
    await expect(router.resolveSelected(selection, tenantScope, () => NOW + 400)).resolves.toBeDefined()
    await expect(router.resolveSelected(selection, tenantScope, () => NOW + 401)).rejects.toMatchObject({ reason: "lag-exceeded" })
  })
  it("a selection resolves through the binding's own scope check", async () => {
    const wrong = { primary: { capabilities: primaryCaps, resolve: async () => providerFor("primary", otherScope) as never } }
    const router = new TrustedPersistenceRouter(wrong)
    const { selection } = await router.resolveRead({ scope: otherScope, sources: ["primary"] as never, consistency: "strong" })
    await expect(router.resolveSelected(selection, tenantScope)).rejects.toThrow(/different execution scope/)
  })
  it("surfaces typed errors that are also configuration errors", async () => {
    const { router } = make(10_000)
    const error = await route(router, { class: "bounded-stale", maxLagMs: 1 } as never).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConfigurationError)
    expect(error).toBeInstanceOf(ReadConsistencyUnprovableError)
  })
})
