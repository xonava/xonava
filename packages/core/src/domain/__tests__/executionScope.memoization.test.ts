import { describe, expect, it } from "vitest"
import { CanonicalJsonError } from "../../serialization/canonicalJson"
import { encodeExecutionScopeId, executionScopesEqual, type ExecutionScope } from "../executionScope"

const scopes: ExecutionScope[] = [
  { kind: "tenant", tenantId: "t1" }, { kind: "tenant", tenantId: "ünï-ço∂é 🙂" }, { kind: "platform", platformKey: "p" },
  { kind: "system", systemKey: "s" }, { kind: "application", applicationKey: "a" },
]

describe("execution scope ids are reused only for a scope that validates to the same content", () => {
  it("answers the same id for a frozen scope, its mutable copy, a spread copy and a JSON round trip, on every call", () => {
    for (const scope of scopes) {
      const mutable = encodeExecutionScopeId({ ...scope })
      const frozen = Object.freeze({ ...scope })
      for (let call = 0; call < 3; call += 1) expect(encodeExecutionScopeId(frozen)).toBe(mutable)
      expect(encodeExecutionScopeId({ ...frozen })).toBe(mutable)
      expect(encodeExecutionScopeId(JSON.parse(JSON.stringify(frozen)) as ExecutionScope)).toBe(mutable)
      expect(executionScopesEqual(frozen, { ...scope })).toBe(true)
    }
  })

  it("encodes a scope that can still change from its current values", () => {
    const scope = { kind: "tenant", tenantId: "t1" } as { kind: "tenant"; tenantId: string }
    const first = encodeExecutionScopeId(scope)
    scope.tenantId = "t2"
    expect(encodeExecutionScopeId(scope)).not.toBe(first)
    expect(encodeExecutionScopeId(scope)).toBe(encodeExecutionScopeId({ kind: "tenant", tenantId: "t2" }))
    // Sealed or non-extensible is not frozen: its values can still change.
    const sealed = Object.seal({ kind: "tenant", tenantId: "t1" }) as { kind: "tenant"; tenantId: string }
    const sealedId = encodeExecutionScopeId(sealed)
    sealed.tenantId = "t3"
    expect(encodeExecutionScopeId(sealed)).not.toBe(sealedId)
  })

  it("encodes a frozen scope whose properties are getters from its current values", () => {
    let answer = "t1"
    const scope = Object.freeze({ kind: "tenant", get tenantId() { return answer } }) as unknown as ExecutionScope
    const first = encodeExecutionScopeId(scope)
    answer = "t2"
    expect(encodeExecutionScopeId(scope)).not.toBe(first)
    expect(encodeExecutionScopeId(scope)).toBe(encodeExecutionScopeId({ kind: "tenant", tenantId: "t2" }))
  })

  it("refuses an invalid scope every time, frozen or not, with the same error", () => {
    const invalid = [
      { kind: "tenant", tenantId: "  " }, { kind: "tenant", tenantId: "t1", extra: 1 }, { kind: "tenant" }, { kind: "unknown" }, { kind: 5 }, {}, null, undefined, "tenant", [], 7,
    ] as unknown[]
    for (const bad of invalid) {
      const frozen = typeof bad === "object" && bad !== null ? Object.freeze(bad) : bad
      for (const candidate of [bad, frozen]) {
        for (let call = 0; call < 2; call += 1) {
          let message = ""
          try { encodeExecutionScopeId(candidate as ExecutionScope) } catch (error) { expect(error).toBeInstanceOf(CanonicalJsonError); message = (error as Error).message }
          expect(message).not.toBe("")
        }
      }
    }
  })

  it("keeps scopes apart whose values look like another scope's key, and refuses an oversized one every time", () => {
    const ids = new Set<string>()
    for (const scope of [{ kind: "tenant", tenantId: "a" }, { kind: "platform", platformKey: "a" }, { kind: "tenant", tenantId: "\u0000a" }, { kind: "application", applicationKey: "tenant\u0000a" }, { kind: "system", systemKey: "a" }] as ExecutionScope[]) {
      for (let call = 0; call < 2; call += 1) ids.add(encodeExecutionScopeId(scope))
    }
    expect(ids.size).toBe(5)
    const oversized = { kind: "tenant", tenantId: "x".repeat(70_000) } as ExecutionScope
    for (let call = 0; call < 2; call += 1) expect(() => encodeExecutionScopeId(oversized)).toThrow(CanonicalJsonError)
  })

  it("stays correct past the size of the remembered set", () => {
    const first = encodeExecutionScopeId({ kind: "tenant", tenantId: "t-first" })
    for (let index = 0; index < 3000; index += 1) encodeExecutionScopeId({ kind: "tenant", tenantId: `t-${index}` })
    expect(encodeExecutionScopeId({ kind: "tenant", tenantId: "t-first" })).toBe(first)
    expect(encodeExecutionScopeId({ kind: "tenant", tenantId: "t-2999" })).not.toBe(first)
  })

  it("keeps two different frozen scopes apart and a cast kind or key a refusal", () => {
    const a = Object.freeze({ kind: "tenant", tenantId: "a" }) as ExecutionScope
    const b = Object.freeze({ kind: "tenant", tenantId: "b" }) as ExecutionScope
    expect(encodeExecutionScopeId(a)).not.toBe(encodeExecutionScopeId(b))
    expect(executionScopesEqual(a, b)).toBe(false)
    expect(() => encodeExecutionScopeId(Object.freeze({ kind: "tenant", platformKey: "p" }) as unknown as ExecutionScope)).toThrow(CanonicalJsonError)
  })
})
