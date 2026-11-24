import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { createSchemaGuard, isSchemaGuard, withSchemaGuard } from "../schemaGuard"

const behind = new ConfigurationError("schema is behind")

function counted(failures = 0) {
  const state = { calls: 0, failures }
  const check = async () => { state.calls += 1; if (state.failures > 0) { state.failures -= 1; throw behind } }
  return { state, check }
}

describe("createSchemaGuard", () => {
  it("runs the check once and never again after it passed", async () => {
    const { state, check } = counted()
    const guard = createSchemaGuard({ datasourceKey: "primary", check })
    await guard.assert()
    await guard.assert()
    await guard.startupCheck.check()
    expect(state.calls).toBe(1)
  })

  it("shares one in-flight check between concurrent callers", async () => {
    const { state, check } = counted()
    const guard = createSchemaGuard({ check })
    await Promise.all([guard.assert(), guard.assert(), guard.assert()])
    expect(state.calls).toBe(1)
  })

  it("fails closed on every call until the schema is fixed, and never memoizes a failure", async () => {
    const { state, check } = counted(2)
    const guard = createSchemaGuard({ check })
    await expect(guard.assert()).rejects.toBe(behind)
    await expect(guard.assert()).rejects.toBe(behind)
    expect(state.calls).toBe(2)
    await guard.assert()
    await guard.assert()
    expect(state.calls).toBe(3)
  })

  it("turns a synchronously throwing check into a rejection", async () => {
    const guard = createSchemaGuard({ check: () => { throw behind } })
    await expect(guard.assert()).rejects.toBe(behind)
  })

  it("names its startup check after the datasource, or with the legacy key without one", () => {
    expect(createSchemaGuard({ datasourceKey: "primary", check: async () => undefined }).startupCheck.key).toBe("framework-schema-version:primary")
    expect(createSchemaGuard({ check: async () => undefined }).startupCheck.key).toBe("framework-schema-version")
    expect(createSchemaGuard({ datasourceKey: "primary", check: async () => undefined }).datasourceKey).toBe("primary")
  })

  it("rejects options without a check, and an empty datasource key", () => {
    expect(() => createSchemaGuard({} as never)).toThrow(new ConfigurationError("schema guard needs a check function"))
    expect(() => createSchemaGuard(undefined as never)).toThrow(new ConfigurationError("schema guard needs a check function"))
    expect(() => createSchemaGuard({ datasourceKey: " ", check: async () => undefined })).toThrow(ConfigurationError)
  })

  it("is frozen and recognised by isSchemaGuard only when built here", () => {
    const guard = createSchemaGuard({ check: async () => undefined })
    expect(Object.isFrozen(guard)).toBe(true)
    expect(Object.isFrozen(guard.startupCheck)).toBe(true)
    expect(isSchemaGuard(guard)).toBe(true)
    for (const other of [null, undefined, {}, { assert: () => undefined }, { startupCheck: {} }, { assert: "x", startupCheck: {} }, "guard", 1]) expect(isSchemaGuard(other)).toBe(false)
  })
})

describe("withSchemaGuard", () => {
  class Store { value = 7; calls = 0; async read(id: string) { this.calls += 1; return `${id}:${this.value}` } }

  it("returns the target untouched without a guard", () => {
    const store = new Store()
    expect(withSchemaGuard(store, undefined)).toBe(store)
  })

  it("awaits the guard before the first operation and refuses every call while the schema is bad", async () => {
    const { state, check } = counted(2)
    const store = new Store()
    const guarded = withSchemaGuard(store, createSchemaGuard({ check }))
    await expect(guarded.read("a")).rejects.toBe(behind)
    await expect(guarded.read("a")).rejects.toBe(behind)
    expect(store.calls).toBe(0)
    expect(await guarded.read("a")).toBe("a:7")
    expect(await guarded.read("b")).toBe("b:7")
    expect(state.calls).toBe(3)
    expect(store.calls).toBe(2)
  })

  it("passes non-function properties through", () => {
    const guarded = withSchemaGuard(new Store(), createSchemaGuard({ check: async () => undefined }))
    expect(guarded.value).toBe(7)
  })

  it("rejects a guard that was not created by createSchemaGuard", () => {
    expect(() => withSchemaGuard(new Store(), { assert: async () => undefined } as never)).toThrow(new ConfigurationError("schemaGuard must be created by createSchemaGuard or an adapter's create<Dialect>SchemaGuard"))
  })
})
