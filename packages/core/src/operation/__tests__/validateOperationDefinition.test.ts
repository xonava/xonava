import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain"
import { validateOperationDefinition } from "../validateOperationDefinition"

const execute = async () => ({})

describe("validateOperationDefinition", () => {
  it("rejects unknown audit guarantees", () => {
    expect(() => validateOperationDefinition({
      key: "invalid-audit",
      kind: "read", exposure: "public",
      audit: {
        action: "read",
        resourceType: "record",
        auditGuarantee: "nonsense" as never,
        resolveResourceId: () => "record-1",
      },
      execute,
    })).toThrow(ValidationError)
  })

  it("rejects required best-effort audit", () => {
    expect(() => validateOperationDefinition({
      key: "required-best-effort-audit",
      kind: "mutation",
      idempotency: { mode: "forbidden" },
      atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async () => ({ allowed: true }) },
      execute,
      audit: {
        required: true,
        action: "write",
        resourceType: "record",
        auditGuarantee: "best-effort",
        resolveResourceId: () => "record-1",
      },
    })).toThrow(ConfigurationError)
  })

  it("rejects invalid and duplicate runtime capabilities", () => {
    expect(() => validateOperationDefinition({
      key: "invalid-capability",
      kind: "read", exposure: "public",
      requiredRuntimeCapabilities: ["unknown" as never],
      execute,
    })).toThrow(ValidationError)

    expect(() => validateOperationDefinition({
      key: "duplicate-capability",
      kind: "read", exposure: "public",
      requiredRuntimeCapabilities: ["cache", "cache"],
      execute,
    })).toThrow("Duplicate runtime capability")
  })

  it("rejects unknown atomicity properties", () => {
    expect(() => validateOperationDefinition({
      key: "unknown-atomicity-property",
      kind: "read", exposure: "public",
      atomicity: { kind: "standard", mode: "required", extra: true } as never,
      execute,
    })).toThrow("Unknown property")
  })

  it("validates bounded transaction retry configuration", () => {
    expect(() => validateOperationDefinition({
      key: "invalid-retry",
      kind: "read", exposure: "public",
      atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 11, on: ["deadlock"] } },
      execute,
    })).toThrow("maxAttempts")

    expect(() => validateOperationDefinition({
      key: "invalid-retry-delay",
      kind: "read", exposure: "public",
      atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 100, maxMs: 50 } } },
      execute,
    })).toThrow(/maxDelayMs/)

    expect(() => validateOperationDefinition({
      key: "retry-without-transaction",
      kind: "read", exposure: "public",
      atomicity: { kind: "standard", mode: "none", retry: { maxAttempts: 2, on: ["deadlock"] } },
      execute,
    })).toThrow("requires required atomicity")
  })

  it("refuses the removed retryable-transaction execution mode with a ConfigurationError naming atomicity.retry", () => {
    const definition = {
      key: "removed-mode",
      kind: "read", exposure: "public",
      atomicity: { kind: "standard", mode: "required" },
      execution: { kind: "retryable-transaction", maxAttempts: 2, delay: 0, backoff: 2, maxDelay: 0 },
      execute,
    } as never
    expect(() => validateOperationDefinition(definition)).toThrow(ConfigurationError)
    expect(() => validateOperationDefinition(definition)).toThrow(/removed in 0\.5\.0.*atomicity: \{ kind: "standard", mode: "required", retry: \{ maxAttempts, on \} \}/)
  })

  it("accepts valid audit and runtime capability configuration", () => {
    expect(validateOperationDefinition({
      key: "valid-definition",
      kind: "read", exposure: "public",
      requiredRuntimeCapabilities: ["cache"],
      audit: {
        action: "read",
        resourceType: "record",
        auditGuarantee: "best-effort",
        resolveResourceId: () => "record-1",
      },
      execute,
    }).key).toBe("valid-definition")
  })

  it("requires authorization and required atomicity for explicit mutations", () => {
    expect(() => validateOperationDefinition({
      key: "mutation-without-authorization",
      kind: "mutation",
      idempotency: { mode: "forbidden" },
      atomicity: { kind: "standard", mode: "required" },
      execute,
    } as never)).toThrow(ConfigurationError)

    expect(() => validateOperationDefinition({
      key: "mutation-without-transaction",
      kind: "mutation",
      idempotency: { mode: "forbidden" },
      authorization: { authorize: async () => ({ allowed: true }) },
      atomicity: { kind: "standard", mode: "preferred" },
      execute,
    } as never)).toThrow(ConfigurationError)

    expect(() => validateOperationDefinition({
      key: "sensitive-read",
      kind: "read", exposure: "public",
      securitySensitive: true,
      execute,
    })).toThrow(ConfigurationError)
  })

  describe("unconstrainedCommands (removed in 0.6.0)", () => {
    const authorization = { authorize: async () => ({ allowed: true as const }) }
    const batch = (extra: Record<string, unknown> = {}) => ({
      key: "batch", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, authorization,
      prepare: async () => ({ commands: [], result: {} }), ...extra,
    }) as never

    it("refuses any declaration on an atomic-batch mutation, naming the removal and the replacement", () => {
      for (const value of [true, false, 1, "true", null, undefined, {}]) {
        const error = (() => { try { validateOperationDefinition(batch({ unconstrainedCommands: value })) } catch (e) { return e } })()
        expect(error).toBeInstanceOf(ConfigurationError)
        expect((error as Error).message).toMatch(/unconstrainedCommands, which was removed in 0\.6\.0/)
        expect((error as Error).message).toContain('commands: "semantic"')
        expect((error as Error).message).toContain("batch")
      }
      expect(() => validateOperationDefinition(batch())).not.toThrow()
    })

    it("refuses it on every other definition shape too", () => {
      expect(() => validateOperationDefinition({
        key: "standard", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization, execute, unconstrainedCommands: true,
      } as never)).toThrow(/was removed in 0\.6\.0/)
      expect(() => validateOperationDefinition({ key: "bare", kind: "mutation", idempotency: { mode: "forbidden" }, authorization, execute, unconstrainedCommands: true } as never)).toThrow(ConfigurationError)
      expect(() => validateOperationDefinition({ key: "read", kind: "read", exposure: "public", execute, unconstrainedCommands: true } as never)).toThrow(/was removed in 0\.6\.0/)
      expect(() => validateOperationDefinition(batch({ kind: "read", exposure: "public", unconstrainedCommands: true }))).toThrow(/was removed in 0\.6\.0/)
    })

    it("refuses it on the standard mutation's atomic-batch fallback", () => {
      const fallback = (extra: Record<string, unknown>) => ({
        key: "fallback", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization, execute,
        atomicBatch: { prepare: async () => ({ commands: [], result: {} }), ...extra },
      }) as never
      for (const value of [true, false, undefined]) {
        expect(() => validateOperationDefinition(fallback({ unconstrainedCommands: value }))).toThrow(/was removed in 0\.6\.0/)
      }
      expect(() => validateOperationDefinition(fallback({}))).not.toThrow()
      expect(() => validateOperationDefinition(fallback({ commands: "semantic" }))).not.toThrow()
      for (const value of ["opaque", true, undefined, null]) {
        expect(() => validateOperationDefinition(fallback({ commands: value }))).toThrow('Operation fallback atomic-batch fallback must declare commands: "semantic"')
      }
    })
  })
})
