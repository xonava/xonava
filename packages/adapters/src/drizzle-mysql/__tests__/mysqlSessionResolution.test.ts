import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createReadOnlyPersistenceProvider, createTenantScopedPersistenceProvider, type PersistenceProvider } from "@xonava/core/persistence"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, getDrizzleMySqlSession } from "../drizzlePersistenceProvider"
import { mySqlSessions } from "../mysqlSessions"
import { createScriptedDb } from "../../__tests__/support/scriptedDb"

const provider = () => createDrizzleMySqlPersistenceProvider({ db: createScriptedDb("mysql", () => [{ affectedRows: 1 }, undefined]).db as never, registry: new DrizzleMySqlEntityRegistry() })

describe("MySQL session resolution for framework stores", () => {
  it("resolves the session through the tenant-scoped view the operation hands the stores", () => {
    const root = provider()
    const tenant = createTenantScopedPersistenceProvider(root, "tenant-1")
    for (const view of [tenant, createTenantScopedPersistenceProvider(tenant, "tenant-1")]) {
      expect(mySqlSessions.resolve(view)).toBe(getDrizzleMySqlSession(root))
    }
  })

  describe("adversarial: the public accessor never hands out a session through a view", () => {
    it("refuses every view although the stores may resolve it", () => {
      const root = provider()
      const tenant = createTenantScopedPersistenceProvider(root, "tenant-1")
      for (const view of [tenant, createTenantScopedPersistenceProvider(tenant, "tenant-1")]) {
        expect(() => getDrizzleMySqlSession(view)).toThrow(new ConfigurationError("No Drizzle MySQL session found for this persistence provider"))
      }
    })

    it("finds no session for lookalikes or the read-only view", () => {
      const root = provider()
      const tenant = createTenantScopedPersistenceProvider(root, "tenant-1")
      for (const forged of [{ ...tenant }, Object.create(tenant), new Proxy(root, {}), createReadOnlyPersistenceProvider(root), {}] as PersistenceProvider[]) {
        expect(() => mySqlSessions.resolve(forged)).toThrow(ConfigurationError)
      }
    })
  })
})
