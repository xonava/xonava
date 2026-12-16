import { describe, expect, it } from "vitest"
import * as errors from "../errors"
import { FrameworkCoreError, PublicBusinessError, type FrameworkCoreErrorCode } from "../errors"

type Row = readonly [FrameworkCoreErrorCode, string, boolean, string, string]

/** The whole taxonomy: code, public message, retryable, category, public code. A change to any cell is a public contract change. */
const TABLE: readonly Row[] = [
  ["UNAUTHORIZED", "Unauthorized", false, "authentication", "UNAUTHORIZED"],
  ["FORBIDDEN", "Forbidden", false, "authorization", "FORBIDDEN"],
  ["CAPABILITY_REQUIRED", "Forbidden", false, "authorization", "CAPABILITY_REQUIRED"],
  ["VALIDATION_ERROR", "Validation failed", false, "validation", "VALIDATION_ERROR"],
  ["BAD_REQUEST", "Business rule violation", false, "validation", "BAD_REQUEST"],
  ["CONFLICT", "Conflict", false, "conflict", "CONFLICT"],
  ["OPTIMISTIC_CONCURRENCY_FAILED", "Conflict", false, "conflict", "OPTIMISTIC_CONCURRENCY_FAILED"],
  ["STALE_CLAIM", "Conflict", false, "conflict", "STALE_CLAIM"],
  ["REQUIRED_HEADER_MISSING", "A required request header is missing", false, "validation", "REQUIRED_HEADER_MISSING"],
  ["PRECONDITION_REQUIRED", "A precondition header is required", false, "validation", "PRECONDITION_REQUIRED"],
  ["IDEMPOTENCY_KEY_NOT_ALLOWED", "An Idempotency-Key is not accepted for this operation", false, "validation", "IDEMPOTENCY_KEY_NOT_ALLOWED"],
  ["NOT_FOUND", "Not found", false, "not-found", "NOT_FOUND"],
  ["RATE_LIMIT_EXCEEDED", "Rate limit exceeded", true, "rate-limit", "RATE_LIMIT_EXCEEDED"],
  ["RETRYABLE_PERSISTENCE_ERROR", "Service temporarily unavailable", true, "dependency", "SERVICE_UNAVAILABLE"],
  ["UNAVAILABLE", "Service temporarily unavailable", true, "dependency", "SERVICE_UNAVAILABLE"],
  ["TIMEOUT", "The operation timed out", true, "dependency", "TIMEOUT"],
  ["CANCELLED", "The operation was cancelled", false, "internal", "CANCELLED"],
  ["PERSISTENCE_ERROR", "Internal Server Error", false, "dependency", "INTERNAL_SERVER_ERROR"],
  ["RUNTIME_CAPABILITY_REQUIRED", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["CONFIGURATION_ERROR", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["INVALID_POLICY_CONFIGURATION", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["AUDIT_SINK_MISSING", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["AUDIT_ACTOR_MISSING", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["OUTBOX_SINK_MISSING", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["OPERATION_CONTEXT_INACTIVE", "Internal Server Error", false, "internal", "INTERNAL_SERVER_ERROR"],
  ["EFFECT_REGISTRATION_CLOSED", "Internal Server Error", false, "internal", "INTERNAL_SERVER_ERROR"],
  ["EFFECT_COLLECTOR_DISPOSED", "Internal Server Error", false, "internal", "INTERNAL_SERVER_ERROR"],
  ["EFFECTS_ALREADY_DRAINED", "Internal Server Error", false, "internal", "INTERNAL_SERVER_ERROR"],
  ["UNTYPED_EFFECT", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
  ["EFFECT_NOT_DEFERRABLE", "Internal Server Error", false, "configuration", "INTERNAL_SERVER_ERROR"],
]

describe("the error taxonomy", () => {
  it.each(TABLE)("%s answers with its public message, retryability, category and public code", (code, safeMessage, retryable, category, publicCode) => {
    const error = new FrameworkCoreError("internal detail", code)
    expect({ code: error.code, safeMessage: error.safeMessage, retryable: error.retryable, category: error.category, publicCode: error.publicCode })
      .toStrictEqual({ code, safeMessage, retryable, category, publicCode })
  })

  it("covers every code the type names, and degrades an unknown code to a configuration error", () => {
    expect(new Set(TABLE.map((row) => row[0])).size).toBe(30)
    const unknown = new FrameworkCoreError("x", "NOT_A_CODE" as FrameworkCoreErrorCode)
    expect(unknown.code).toBe("CONFIGURATION_ERROR")
    expect(unknown.category).toBe("configuration")
  })

  it("names its persistence failure classes", () => {
    expect([...errors.PERSISTENCE_FAILURE_CLASSIFICATIONS]).toStrictEqual(["deadlock", "serialization_failure", "lock_timeout", "unique_violation", "unknown"])
  })
})

describe("every error class", () => {
  const classes: ReadonlyArray<readonly [string, () => FrameworkCoreError, FrameworkCoreErrorCode, string]> = [
    ["TimeoutError", () => new errors.TimeoutError(), "TIMEOUT", "The operation timed out"],
    ["CancelledError", () => new errors.CancelledError(), "CANCELLED", "The operation was cancelled"],
    ["UnavailableError", () => new errors.UnavailableError(), "UNAVAILABLE", "Service temporarily unavailable"],
    ["ForbiddenError", () => new errors.ForbiddenError(), "FORBIDDEN", "Forbidden"],
    ["UnauthorizedError", () => new errors.UnauthorizedError(), "UNAUTHORIZED", "Unauthorized"],
    ["ConflictError", () => new errors.ConflictError(), "CONFLICT", "Conflict"],
    ["StaleClaimError", () => new errors.StaleClaimError(), "STALE_CLAIM", "Claim token is stale or its lease has expired"],
    ["RetryablePersistenceError", () => new errors.RetryablePersistenceError(), "RETRYABLE_PERSISTENCE_ERROR", "A transient persistence failure occurred"],
    ["TransactionRolledBackError", () => new errors.TransactionRolledBackError(), "RETRYABLE_PERSISTENCE_ERROR", "The transaction was rolled back by the database"],
    ["NotFoundError", () => new errors.NotFoundError(), "NOT_FOUND", "Not found"],
    ["CapabilityError", () => new errors.CapabilityError(), "CAPABILITY_REQUIRED", "Required capability is not available"],
    ["RuntimeCapabilityError", () => new errors.RuntimeCapabilityError(), "RUNTIME_CAPABILITY_REQUIRED", "Required runtime capability is not available"],
    ["ValidationError", () => new errors.ValidationError(), "VALIDATION_ERROR", "Validation error"],
    ["BusinessRuleError", () => new errors.BusinessRuleError(), "BAD_REQUEST", "Business rule violation"],
    ["PersistenceError", () => new errors.PersistenceError(), "PERSISTENCE_ERROR", "Persistence operation failed"],
    ["AuditSinkMissingError", () => new errors.AuditSinkMissingError(), "AUDIT_SINK_MISSING", "Audit sink is required but missing"],
    ["AuditActorMissingError", () => new errors.AuditActorMissingError(), "AUDIT_ACTOR_MISSING", "Audit actor is required but missing"],
    ["OutboxSinkMissingError", () => new errors.OutboxSinkMissingError(), "OUTBOX_SINK_MISSING", "Outbox sink is required but missing"],
    ["ConfigurationError", () => new errors.ConfigurationError(), "CONFIGURATION_ERROR", "Configuration error"],
    ["UnsupportedCapabilityError", () => new errors.UnsupportedCapabilityError(), "CAPABILITY_REQUIRED", "Unsupported capability"],
    ["OptimisticConcurrencyError", () => new errors.OptimisticConcurrencyError(), "OPTIMISTIC_CONCURRENCY_FAILED", "Optimistic concurrency conflict — version mismatch"],
    ["TenantScopeViolationError", () => new errors.TenantScopeViolationError(), "CONFIGURATION_ERROR", "Tenant scope violation"],
    ["ImmutableFieldViolationError", () => new errors.ImmutableFieldViolationError(), "VALIDATION_ERROR", "Immutable field violation"],
    ["TransactionUnavailableError", () => new errors.TransactionUnavailableError(), "CONFIGURATION_ERROR", "Transaction is unavailable"],
    ["OperationContextInactiveError", () => new errors.OperationContextInactiveError(), "OPERATION_CONTEXT_INACTIVE", "Operation context is no longer active"],
    ["EffectRegistrationClosedError", () => new errors.EffectRegistrationClosedError(), "EFFECT_REGISTRATION_CLOSED", "Effect registration is closed"],
    ["EffectCollectorDisposedError", () => new errors.EffectCollectorDisposedError(), "EFFECT_COLLECTOR_DISPOSED", "Effect collector has been disposed"],
    ["EffectCollectorDrainedError", () => new errors.EffectCollectorDrainedError(), "EFFECTS_ALREADY_DRAINED", "Deferred effects have already been drained"],
    ["UntypedEffectError", () => new errors.UntypedEffectError(), "UNTYPED_EFFECT", "Effect has no core-issued kind"],
    ["EffectNotDeferrableError", () => new errors.EffectNotDeferrableError(), "EFFECT_NOT_DEFERRABLE", "Commit-only effect cannot be deferred to commit"],
  ]

  it.each(classes)("%s carries its name, code and default message", (name, make, code, message) => {
    const error = make()
    expect(error.name).toBe(name)
    expect(error.code).toBe(code)
    expect(error.message).toBe(message)
    expect(error).toBeInstanceOf(FrameworkCoreError)
  })

  it("keeps the classification a persistence adapter supplied", () => {
    expect(new errors.TimeoutError("t", undefined, "lock_timeout").classification).toBe("lock_timeout")
    expect(new errors.ConflictError("c", undefined, "unique_violation").classification).toBe("unique_violation")
    expect(new errors.TimeoutError().classification).toBeUndefined()
    expect(new errors.ConflictError().classification).toBeUndefined()
    expect(new errors.RetryablePersistenceError().classification).toBe("unknown")
    expect(new errors.RetryablePersistenceError().kind).toBe("retryable")
    expect(new errors.PersistenceError("p", undefined, "deadlock").classification).toBe("deadlock")
    expect(new errors.TransactionRolledBackError("r", undefined, "deadlock").classification).toBe("deadlock")
  })
})

describe("the remedy pattern", () => {
  it("takes the last clause, tolerating a missing final period and trailing space", () => {
    expect(new errors.ConfigurationError("It broke because of this. Fix: do the thing").remedy).toBe("do the thing")
    expect(new errors.ConfigurationError("It broke because of this. Fix: do the thing.  \n").remedy).toBe("do the thing")
    expect(new errors.ConfigurationError("It broke because of this. Fix: do the first thing.\nThen the second.").remedy).toBe("do the first thing.\nThen the second")
    expect(new errors.ConfigurationError("It broke because of this. Fix: ").remedy).toBeUndefined()
    expect(new errors.ConfigurationError("Prefix: nothing to do here").remedy).toBeUndefined()
    expect(new errors.ConfigurationError("It broke because of this. SomeFix: do the thing.").remedy).toBeUndefined()
  })
})

describe("the remedy property", () => {
  it("is read-only and stays out of enumeration and JSON", () => {
    const error = new errors.ConfigurationError("It broke because of this. Fix: do the thing.")
    expect(Object.keys(error)).not.toContain("remedy")
    expect(JSON.stringify(error)).not.toContain("do the thing")
    expect(Object.getOwnPropertyDescriptor(error, "remedy")).toMatchObject({ enumerable: false, writable: false, configurable: false })
  })
})

describe("PublicBusinessError overrides", () => {
  it("makes the application values read-only, enumerable own properties", () => {
    const error = new PublicBusinessError({ publicCode: "OUT_OF_STOCK", publicMessage: "Out of stock" })
    for (const key of ["safeMessage", "publicCode"] as const) {
      expect(Object.getOwnPropertyDescriptor(error, key)).toMatchObject({ enumerable: true, writable: false, configurable: false })
    }
  })

  it("refuses a code that is not a string even when it prints like a valid one", () => {
    const lookalike = { toString: () => "OUT_OF_STOCK" }
    expect(() => new PublicBusinessError({ publicCode: lookalike as never, publicMessage: "Out of stock" })).toThrow(/publicCode must match/)
  })
})

describe("InvalidPolicyConfigurationError", () => {
  it("carries the optional catalog fields only when given", () => {
    const bare = new errors.InvalidPolicyConfigurationError("bad", { moduleKey: "m", policyId: null, issues: [] })
    expect(bare.catalogModuleKey).toBeUndefined()
    expect(bare.missingFields).toBeUndefined()
    const full = new errors.InvalidPolicyConfigurationError("bad", { moduleKey: "m", policyId: "p", issues: [], catalogModuleKey: "c", missingFields: ["f"] })
    expect(full.catalogModuleKey).toBe("c")
    expect(full.missingFields).toStrictEqual(["f"])
  })
})

describe("PublicBusinessError input", () => {
  const ok = { publicCode: "OUT_OF_STOCK", publicMessage: "Out of stock" }
  it("accepts the shortest and longest allowed codes and rejects outside them", () => {
    expect(new PublicBusinessError({ ...ok, publicCode: "ABC" }).publicCode).toBe("ABC")
    expect(new PublicBusinessError({ ...ok, publicCode: `A${"B".repeat(63)}` }).publicCode).toHaveLength(64)
    expect(() => new PublicBusinessError({ ...ok, publicCode: "AB" })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: `A${"B".repeat(64)}` })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: "aBC" })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: "1BC" })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: "ABC-D" })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: "ABc" })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: " ABC" })).toThrow(/publicCode must match/)
    expect(() => new PublicBusinessError({ ...ok, publicCode: "ABC " })).toThrow(/publicCode must match/)
  })

  it("bounds the field list and each field name", () => {
    expect(new PublicBusinessError({ ...ok, fields: Array.from({ length: 20 }, (_, i) => `f${String(i)}`) }).fields).toHaveLength(20)
    expect(() => new PublicBusinessError({ ...ok, fields: Array.from({ length: 21 }, (_, i) => `f${String(i)}`) })).toThrow(/fields must have at most 20/)
    expect(new PublicBusinessError({ ...ok, fields: ["a".repeat(200)] }).fields[0]).toHaveLength(200)
    expect(() => new PublicBusinessError({ ...ok, fields: ["a".repeat(201)] })).toThrow(/fields must have at most 20/)
    expect(() => new PublicBusinessError({ ...ok, fields: [""] })).toThrow(/fields must have at most 20/)
    expect(() => new PublicBusinessError({ ...ok, fields: [1 as never] })).toThrow(/fields must have at most 20/)
    expect(() => new PublicBusinessError({ ...ok, fields: "a" as never })).toThrow(/fields must have at most 20/)
  })

  it("bounds the public message", () => {
    expect(new PublicBusinessError({ ...ok, publicMessage: "a" }).safeMessage).toBe("a")
    expect(new PublicBusinessError({ ...ok, publicMessage: "a".repeat(200) }).safeMessage).toHaveLength(200)
    expect(() => new PublicBusinessError({ ...ok, publicMessage: "" })).toThrow(/publicMessage must be 1-200/)
    expect(() => new PublicBusinessError({ ...ok, publicMessage: "a".repeat(201) })).toThrow(/publicMessage must be 1-200/)
    expect(() => new PublicBusinessError({ ...ok, publicMessage: "a\nb" })).toThrow(/publicMessage must be 1-200/)
    expect(() => new PublicBusinessError({ ...ok, publicMessage: "a\u007fb" })).toThrow(/publicMessage must be 1-200/)
    expect(() => new PublicBusinessError({ ...ok, publicMessage: "a\u009fb" })).toThrow(/publicMessage must be 1-200/)
    expect(() => new PublicBusinessError({ ...ok, publicMessage: 1 as never })).toThrow(/publicMessage must be 1-200/)
  })

  it("refuses a code that collides with a framework or transport code", () => {
    for (const code of ["NOT_FOUND", "SERVICE_UNAVAILABLE", "INTERNAL_SERVER_ERROR", "INVALID_JSON", "REQUEST_BODY_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "BODY_NOT_ACCEPTED"]) {
      expect(() => new PublicBusinessError({ ...ok, publicCode: code })).toThrow(/publicCode must not equal a framework error code/)
    }
  })
})
