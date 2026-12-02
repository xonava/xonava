import { describe, expect, it } from "vitest"
import * as persistenceBarrel from "../../persistence"
import * as operationBarrel from "../index"
import * as coreRoot from "../../index"
import { createReadOnlyPersistenceProvider, createTenantScopedPersistenceProvider, persistenceRoot, type InteractiveTransactionProvider, type PersistenceProvider } from "../../persistence"
import { createAuthorizedExecutionPlan } from "../../security"
import { createExecutionDeadline } from "../deadline"
import { createPlanConstrainedPersistenceProvider } from "../authorizationPlanEnforcement"
import { guardPersistenceIo } from "../persistenceIoGuard"

const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 } as InteractiveTransactionProvider["capabilities"]
const principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } } as const
const scope = { kind: "tenant", tenantId: "tenant-1" } as const
const plan = createAuthorizedExecutionPlan({
  identity: { actor: principal, subject: principal }, scope, action: "records.read", operationKind: "read",
  readableFields: new Set(["id"]), writableFields: new Set(), obligations: [], dynamicFacts: [], policy: { key: "policy", version: 1, digest: "a".repeat(64) },
} as never)

/** An adapter-shaped provider: each transaction hands the callback a distinct provider of its own. */
function adapterProvider(): InteractiveTransactionProvider {
  const make = (): InteractiveTransactionProvider => {
    const self: InteractiveTransactionProvider = {
      dialect: "spy", capabilities,
      repository: (() => ({})) as never,
      runInTransaction: async (work) => work(make()),
    }
    return self
  }
  return make()
}
const clock = { now: () => new Date("2030-01-01T00:00:00.000Z") }
const io = { deadline: createExecutionDeadline(new Date("2031-01-01T00:00:00.000Z")) }

describe("persistenceRoot", () => {
  it("names a provider's own identity, stably, and marks it as not derived", () => {
    const provider = adapterProvider()
    const first = persistenceRoot(provider)
    expect(first.derived).toBe(false)
    expect(persistenceRoot(provider).key).toBe(first.key)
    expect(persistenceRoot(adapterProvider()).key).not.toBe(first.key)
  })

  it("gives the tenant-scoped, plan-constrained and io-guarded views the root key of what they wrap, marked derived", () => {
    const provider = adapterProvider()
    const root = persistenceRoot(provider).key
    const tenant = createTenantScopedPersistenceProvider(provider, "tenant-1")
    const guarded = guardPersistenceIo(provider, { clock, io })
    const constrained = createPlanConstrainedPersistenceProvider(provider, plan)
    for (const view of [tenant, guarded, constrained]) {
      expect(persistenceRoot(view)).toEqual({ key: root, derived: true })
    }
    // Stacked views still resolve to the one root.
    const stacked = createPlanConstrainedPersistenceProvider(guardPersistenceIo(createTenantScopedPersistenceProvider(provider, "tenant-1"), { clock, io }), plan)
    expect(persistenceRoot(stacked)).toEqual({ key: root, derived: true })
  })

  it("resolves the provider a transaction hands out, not the one outside it", async () => {
    const provider = adapterProvider()
    const outside = persistenceRoot(provider).key
    const tenant = createTenantScopedPersistenceProvider(provider, "tenant-1")
    await (tenant as unknown as InteractiveTransactionProvider).runInTransaction(async (inner: PersistenceProvider) => {
      const view = persistenceRoot(inner)
      expect(view.derived).toBe(true)
      expect(view.key).not.toBe(outside)
      return undefined
    })
    await guardPersistenceIo(provider, { clock, io }).runInTransaction(async (inner) => {
      expect(persistenceRoot(inner).key).not.toBe(outside)
      expect(persistenceRoot(inner).derived).toBe(true)
    })
  })

  it("does not link the read-only view, which must never reach a writable session", () => {
    const provider = adapterProvider()
    const readOnly = createReadOnlyPersistenceProvider(provider) as unknown as PersistenceProvider
    expect(persistenceRoot(readOnly).key).not.toBe(persistenceRoot(provider).key)
    expect(persistenceRoot(readOnly).derived).toBe(false)
  })

  describe("adversarial: user code cannot obtain or forge a root", () => {
    it("hands out only an opaque, frozen key that is not a provider and cannot be altered", () => {
      const tenant = createTenantScopedPersistenceProvider(adapterProvider(), "tenant-1")
      const root = persistenceRoot(tenant)
      expect(Object.isFrozen(root)).toBe(true)
      expect(Object.isFrozen(root.key)).toBe(true)
      expect(Reflect.ownKeys(root.key)).toEqual([])
      expect(typeof (root.key as unknown as { repository?: unknown }).repository).toBe("undefined")
      expect(() => { (root as { derived: boolean }).derived = false }).toThrow(TypeError)
      expect(persistenceRoot(tenant).derived).toBe(true)
    })

    it("does not extend a view's root to copies, prototype wrappers or lookalikes", () => {
      const provider = adapterProvider()
      const tenant = createTenantScopedPersistenceProvider(provider, "tenant-1")
      const root = persistenceRoot(provider).key
      const lookalikes: PersistenceProvider[] = [
        { ...tenant } as PersistenceProvider,
        Object.create(tenant) as PersistenceProvider,
        Object.create(provider) as PersistenceProvider,
        new Proxy(provider, {}) as PersistenceProvider,
        { dialect: provider.dialect, capabilities, repository: provider.repository } as PersistenceProvider,
      ]
      for (const forged of lookalikes) {
        const forgedRoot = persistenceRoot(forged)
        expect(forgedRoot.key).not.toBe(root)
        expect(forgedRoot.derived).toBe(false)
      }
    })

    it("keeps the registration function out of every public entry point", () => {
      for (const entry of [persistenceBarrel, operationBarrel, coreRoot] as Array<Record<string, unknown>>) {
        expect(entry).not.toHaveProperty("registerDerivedPersistenceProvider")
        expect(entry).not.toHaveProperty("unwrapPersistenceProvider")
      }
      expect(typeof persistenceBarrel.persistenceRoot).toBe("function")
    })

    it("cannot be pointed at another root by a second registration of the same view", async () => {
      const { registerDerivedPersistenceProvider } = await import("../../persistence/persistenceRoot")
      const provider = adapterProvider()
      const other = adapterProvider()
      const tenant = createTenantScopedPersistenceProvider(provider, "tenant-1")
      registerDerivedPersistenceProvider(tenant, other)
      expect(persistenceRoot(tenant).key).toBe(persistenceRoot(provider).key)
    })
  })
})
