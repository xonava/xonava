import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain"
import { resolveOperationIdempotencyPolicy } from "../idempotencyPolicy"
import { validateOperationDefinition } from "../validateOperationDefinition"

const allow = { authorize: async () => ({ allowed: true }) }
const execute = async () => ({})
const mutation = (extra: Record<string, unknown> = {}): never =>
  ({ key: "m", kind: "mutation", authorization: allow, atomicity: { kind: "standard", mode: "required" }, execute, ...extra }) as never
const batch = (extra: Record<string, unknown> = {}): never =>
  ({ key: "b", kind: "mutation", authorization: allow, atomicity: { kind: "atomic-batch" }, unconstrainedCommands: true, prepare: async () => ({ commands: [], result: {} }), ...extra }) as never
const allowedModes = 'one of "required", "derived", "forbidden"'

describe("mutation idempotency policy validation", () => {
  it("requires every mutation to declare idempotency, naming the allowed modes", () => {
    for (const make of [mutation, batch]) {
      const key = make === mutation ? "m" : "b"
      const error = (() => { try { validateOperationDefinition(make()) } catch (e) { return e } })()
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toBe(`Mutation operation ${key} must declare idempotency: { mode } with mode ${allowedModes}.`)
    }
  })
  it.each([null, "required", 1, [], true])("rejects the non-object policy %j", value => {
    expect(() => validateOperationDefinition(mutation({ idempotency: value }))).toThrow(ConfigurationError)
  })
  it.each([undefined, "optional", "", "REQUIRED", 1, null])("rejects the invalid mode %j", mode => {
    expect(() => validateOperationDefinition(mutation({ idempotency: { mode } }))).toThrow(`Mutation operation m declares an invalid idempotency mode; use ${allowedModes}.`)
  })
  it("requires a key function for derived", () => {
    for (const key of [undefined, "k", 1, {}]) {
      expect(() => validateOperationDefinition(mutation({ idempotency: { mode: "derived", key } }))).toThrow(
        new ConfigurationError('Mutation operation m declares idempotency mode "derived" and requires a key function: (input) => string.'),
      )
    }
  })
  it("refuses unknown properties, including a key on required and forbidden", () => {
    expect(() => validateOperationDefinition(mutation({ idempotency: { mode: "required", key: () => "k" } }))).toThrow(new ValidationError('Unknown property "key" in idempotency policy for operation m.'))
    expect(() => validateOperationDefinition(mutation({ idempotency: { mode: "forbidden", extra: 1 } }))).toThrow('Unknown property "extra"')
    expect(() => validateOperationDefinition(mutation({ idempotency: { mode: "derived", key: () => "k", extra: 1 } }))).toThrow('Unknown property "extra"')
  })
  it("accepts each mode on standard and atomic-batch mutations", () => {
    const derive = (input: unknown) => String(input)
    for (const make of [mutation, batch]) {
      expect(validateOperationDefinition(make({ idempotency: { mode: "required" } }))).toMatchObject({ idempotency: { mode: "required" } })
      expect(validateOperationDefinition(make({ idempotency: { mode: "forbidden" } }))).toMatchObject({ idempotency: { mode: "forbidden" } })
      expect(validateOperationDefinition(make({ idempotency: { mode: "derived", key: derive } })).idempotency).toMatchObject({ mode: "derived", key: derive })
    }
  })
  it("refuses a read that declares idempotency, even undefined", () => {
    const read = (extra: Record<string, unknown>): never => ({ key: "r", kind: "read", exposure: "public", execute, ...extra }) as never
    expect(() => validateOperationDefinition(read({ idempotency: { mode: "forbidden" } }))).toThrow(new ConfigurationError("Read operation r must not declare idempotency: a read is not idempotent by key."))
    expect(() => validateOperationDefinition(read({ idempotency: undefined }))).toThrow(ConfigurationError)
    expect(validateOperationDefinition(read({})).key).toBe("r")
  })
  it("resolves the policy of a mutation and none for a read", () => {
    const policy = { mode: "required" } as const
    expect(resolveOperationIdempotencyPolicy({ key: "m", kind: "mutation", idempotency: policy } as never)).toBe(policy)
    expect(resolveOperationIdempotencyPolicy({ key: "r", kind: "read" })).toBeUndefined()
  })
})
