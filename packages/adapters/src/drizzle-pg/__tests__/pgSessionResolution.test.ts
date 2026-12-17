import { describe, expect, it, vi } from "vitest"
import { integer, pgTable, text } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import { createExecutionDeadline, guardPersistenceIo } from "@xonava/core/operation"
import { createReadOnlyPersistenceProvider, createTenantScopedPersistenceProvider, type InteractiveTransactionProvider, type PersistenceProvider } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry, getDrizzleSession } from "../drizzlePersistenceProvider"
import { pgSessions } from "../pgSessions"

const table = pgTable("test_rows", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull() })
const entity = { name: "test", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" } } } as never

function provider(): InteractiveTransactionProvider {
  const tx = { execute: vi.fn(async () => undefined) }
  const db = { transaction: async (callback: (handle: unknown) => Promise<unknown>) => callback(tx) }
  const registry = new DrizzleEntityRegistry()
  registry.register(entity, table, { id: table.id, tenantId: table.tenantId, version: table.version })
  return createDrizzlePersistenceProvider({ db: db as never, registry })
}
const clock = { now: () => new Date("2030-01-01T00:00:00.000Z") }
const io = { deadline: createExecutionDeadline(new Date("2031-01-01T00:00:00.000Z")) }

describe("PostgreSQL session resolution for framework stores", () => {
  it("resolves the transaction session through the tenant-scoped and deadline-guarded views the operation hands the stores", async () => {
    const root = provider()
    await root.runInTransaction(async (tx) => {
      const session = getDrizzleSession(tx)
      const tenant = createTenantScopedPersistenceProvider(tx, "tenant-1")
      expect(pgSessions.resolve(tenant)).toBe(session)
      expect(pgSessions.resolve(guardPersistenceIo(tenant, { clock, io }))).toBe(session)
      expect(pgSessions.resolve(tx)).toBe(session)
    })
  })

  it("resolves through the views of a transaction the tenant-scoped provider opened itself", async () => {
    const tenant = createTenantScopedPersistenceProvider(provider(), "tenant-1")
    await (tenant as unknown as InteractiveTransactionProvider).runInTransaction(async (inner: PersistenceProvider) => {
      expect(pgSessions.resolve(inner)).toBeTruthy()
      expect(pgSessions.resolve(inner)).not.toBe(pgSessions.resolve(tenant))
    })
  })

  describe("adversarial: the public accessor never hands out a session through a view", () => {
    it("refuses the tenant-scoped and guarded views of a provider although the stores may resolve them", async () => {
      const root = provider()
      const tenant = createTenantScopedPersistenceProvider(root, "tenant-1")
      const guarded = guardPersistenceIo(root, { clock, io })
      for (const view of [tenant, guarded, createTenantScopedPersistenceProvider(guarded, "tenant-1")]) {
        expect(() => getDrizzleSession(view)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("No Drizzle session found for this persistence provider") }))
        expect(pgSessions.resolve(view)).toBe(getDrizzleSession(root))
      }
      await root.runInTransaction(async (tx) => {
        expect(() => getDrizzleSession(createTenantScopedPersistenceProvider(tx, "tenant-1"))).toThrow(ConfigurationError)
      })
    })

    it("finds no session for lookalikes of a registered provider, nor for the read-only view", () => {
      const root = provider()
      const tenant = createTenantScopedPersistenceProvider(root, "tenant-1")
      const lookalikes = [{ ...tenant }, Object.create(tenant), Object.create(root), new Proxy(root, {}), createReadOnlyPersistenceProvider(root), {}] as PersistenceProvider[]
      for (const forged of lookalikes) {
        expect(() => pgSessions.resolve(forged)).toThrow(ConfigurationError)
        expect(() => getDrizzleSession(forged)).toThrow(ConfigurationError)
      }
    })
  })
})
