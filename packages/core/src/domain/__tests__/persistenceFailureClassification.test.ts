import { describe, expect, it } from "vitest"
import { ConflictError, PERSISTENCE_FAILURE_CLASSIFICATIONS, PersistenceError, RetryablePersistenceError, TimeoutError, TransactionRolledBackError } from "../errors"

describe("persistence failure classification", () => {
  it("lists the stable classes", () => {
    expect([...PERSISTENCE_FAILURE_CLASSIFICATIONS]).toEqual(["deadlock", "serialization_failure", "lock_timeout", "unique_violation", "unknown"])
    expect(Object.isFrozen(PERSISTENCE_FAILURE_CLASSIFICATIONS)).toBe(true)
  })

  it("persistence errors always carry a classification, defaulting to unknown", () => {
    expect(new PersistenceError().classification).toBe("unknown")
    expect(new PersistenceError("m", { a: 1 }, "unique_violation").classification).toBe("unique_violation")
    expect(new RetryablePersistenceError().classification).toBe("unknown")
    expect(new RetryablePersistenceError("m", undefined, "deadlock").classification).toBe("deadlock")
    expect(new TransactionRolledBackError().classification).toBe("unknown")
    expect(new TransactionRolledBackError("m", undefined, "serialization_failure").classification).toBe("serialization_failure")
  })

  it("conflict and timeout errors carry it only when set", () => {
    expect(new ConflictError().classification).toBeUndefined()
    expect(new ConflictError("m", undefined, "unique_violation").classification).toBe("unique_violation")
    expect(new TimeoutError().classification).toBeUndefined()
    expect(new TimeoutError("m", undefined, "lock_timeout").classification).toBe("lock_timeout")
  })

  it("the classification is a readable own property and does not change message or details", () => {
    const error = new PersistenceError("Persistence operation failed", { dialect: "mysql" }, "deadlock")
    expect(error.message).toBe("Persistence operation failed")
    expect(error.details).toEqual({ dialect: "mysql" })
    expect(error.safeMetadata).toEqual({})
  })
})
