import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createTenantScopedPersistenceProvider, type PersistenceProvider } from "@xonava/core/persistence"
import { createProviderSessionRegistry } from "../providerSessionRegistry"

const provider = (): PersistenceProvider => ({ dialect: "spy", capabilities: {} as never, repository: (() => ({})) as never })

describe("createProviderSessionRegistry", () => {
  it("answers `exact` for the registered provider only and `resolve` for it and its views", () => {
    const registry = createProviderSessionRegistry<{ id: number }>("nothing registered")
    const root = provider()
    const session = { id: 1 }
    registry.register(root, session)
    const view = createTenantScopedPersistenceProvider(root, "tenant-1")
    expect(registry.exact(root)).toBe(session)
    expect(registry.resolve(root)).toBe(session)
    expect(registry.resolve(view)).toBe(session)
    expect(() => registry.exact(view)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("nothing registered") }))
  })

  it("keeps registrations apart per provider and per registry, and fails with the configured message", () => {
    const a = createProviderSessionRegistry<string>("a missing")
    const b = createProviderSessionRegistry<string>("b missing")
    const first = provider()
    const second = provider()
    a.register(first, "first")
    expect(() => a.resolve(second)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("a missing") }))
    expect(() => b.resolve(first)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("b missing") }))
    expect(() => b.exact(first)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("b missing") }))
  })

  it("treats a falsy-looking registered session as present", () => {
    const registry = createProviderSessionRegistry<number>("missing")
    const root = provider()
    registry.register(root, 0)
    expect(registry.exact(root)).toBe(0)
  })
})
