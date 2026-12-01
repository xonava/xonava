import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain"
import { createOperationContext } from "../operationContext"
import { createOperation } from "../createOperation"
import { runOperation } from "../operationPipeline"
import type { OperationDefinition, ReadOperationExposure } from "../operationDefinition"
import { validateOperationDefinition } from "../validateOperationDefinition"

const allow = { authorize: async () => ({ allowed: true }) }
const execute = async () => ({})
const capabilities = { interactiveTransactions: false, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true }
const environment = () => createOperationContext({
  persistence: { dialect: "test", capabilities, repository: () => { throw new Error("unused") } } as never,
  runtimeCapabilities: { deferredExecution: false, cache: false } as never,
})
const read = (extra: Record<string, unknown>): OperationDefinition<unknown, unknown> => ({ key: "reader", kind: "read", execute, ...extra }) as never

describe("read operation exposure validation", () => {
  it("requires every read to declare an exposure and names the operation and the allowed values", () => {
    expect(() => validateOperationDefinition(read({}))).toThrow(ConfigurationError)
    expect(() => validateOperationDefinition(read({}))).toThrow('Read operation reader must declare exposure as one of "internal", "protected", "public".')
  })
  it.each(["open", "", "PUBLIC", 1, null, undefined, true])("rejects the invalid exposure %j", value => {
    expect(() => validateOperationDefinition(read({ exposure: value, authorization: allow }))).toThrow(ConfigurationError)
  })
  it("requires an authorizer for a protected read", () => {
    expect(() => validateOperationDefinition(read({ exposure: "protected" }))).toThrow('declares exposure "protected" and requires authorization')
    expect(() => validateOperationDefinition(read({ exposure: "protected", authorization: {} }))).toThrow(ConfigurationError)
    expect(validateOperationDefinition(read({ exposure: "protected", authorization: allow })).key).toBe("reader")
  })
  it("accepts a public or internal read with or without an authorizer", () => {
    for (const exposure of ["public", "internal"] satisfies ReadOperationExposure[]) {
      expect(validateOperationDefinition(read({ exposure }))).toMatchObject({ exposure })
      expect(validateOperationDefinition(read({ exposure, authorization: allow }))).toMatchObject({ exposure })
    }
  })
  it("refuses a mutation that declares an exposure, standard or atomic-batch", () => {
    const mutation = { key: "m", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute }
    expect(() => validateOperationDefinition({ ...mutation, exposure: "protected" } as never)).toThrow("Mutation operation m must not declare exposure")
    expect(() => validateOperationDefinition({ ...mutation, exposure: undefined } as never)).toThrow(ConfigurationError)
    const batch = { key: "b", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "atomic-batch" }, unconstrainedCommands: true, prepare: async () => ({ commands: [], result: {} }) }
    expect(() => validateOperationDefinition({ ...batch, exposure: "public" } as never)).toThrow("Mutation operation b must not declare exposure")
    expect(validateOperationDefinition(batch as never).key).toBe("b")
    expect(validateOperationDefinition(mutation as never).key).toBe("m")
  })
})

describe("read operation exposure at run time", () => {
  it("runs a public read without an authorizer", async () => {
    const op = createOperation({ key: "open-read", kind: "read", exposure: "public", execute: async () => "open" })
    await expect(op.run({ operation: environment(), input: {} })).resolves.toBe("open")
  })
  it("runs a public read with an authorizer and still consults it", async () => {
    let calls = 0
    const op = createOperation({ key: "guarded-public", kind: "read", exposure: "public", authorization: { authorize: async () => { calls++; return { allowed: true } } }, execute: async () => "ok" })
    await expect(op.run({ operation: environment(), input: {} })).resolves.toBe("ok")
    expect(calls).toBe(1)
  })
  it("calls an internal read as a nested operation of server code", async () => {
    const internal: OperationDefinition<string, string> = { key: "internal-read", kind: "read", exposure: "internal", execute: async ({ input }) => `internal:${input}` }
    const parent: OperationDefinition<string, string> = { key: "parent-read", kind: "read", exposure: "protected", authorization: allow, execute: ({ operation, input }) => operation.invoke(internal, input) }
    await expect(runOperation({ operation: environment(), definition: parent, input: "x" })).resolves.toBe("internal:x")
  })
})
