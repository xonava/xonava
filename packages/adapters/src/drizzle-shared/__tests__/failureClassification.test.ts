import { describe, expect, it } from "vitest"
import { BusinessRuleError, ConflictError, FrameworkCoreError, PersistenceError, RetryablePersistenceError, TimeoutError, TransactionRolledBackError, type PersistenceFailureClassification } from "@xonava/core/domain"
import { classifyPersistenceFailure, isUniqueViolation, normalizeDrizzleError, type DrizzleDialect } from "../errors"
import { classifyTransactionFailure } from "../transactionOutcome"

const SECRET = "SELECT secret_col FROM secret_table WHERE token = 'hunter2'"
const driver = (fields: Record<string, unknown>) => Object.assign(new Error(SECRET), fields)
/** drizzle wraps the driver error in a DrizzleQueryError whose own message carries the SQL and params. */
const wrapped = (inner: unknown) => Object.assign(new Error(`Failed query: ${SECRET}\nparams: hunter2`), { cause: inner })

type Case = [string, DrizzleDialect, unknown, PersistenceFailureClassification]
const cases: Case[] = [
  ["pg deadlock", "postgresql", driver({ code: "40P01" }), "deadlock"],
  ["pg serialization", "postgresql", driver({ code: "40001" }), "serialization_failure"],
  ["pg lock not available", "postgresql", driver({ code: "55P03" }), "lock_timeout"],
  ["pg unique", "postgresql", driver({ code: "23505", constraint: "secret_idx", detail: "Key (email)=(a@b.c) already exists." }), "unique_violation"],
  ["pg statement timeout is not a lock timeout", "postgresql", driver({ code: "57014" }), "unknown"],
  ["pg foreign key", "postgresql", driver({ code: "23503" }), "unknown"],
  ["pg numeric code is not a SQLSTATE", "postgresql", driver({ code: 40001 }), "unknown"],
  ["mysql deadlock code", "mysql", driver({ code: "ER_LOCK_DEADLOCK", errno: 1213, sqlState: "40001" }), "deadlock"],
  ["mysql deadlock errno only", "mysql", driver({ errno: 1213 }), "deadlock"],
  ["mysql lock wait code", "mysql", driver({ code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 }), "lock_timeout"],
  ["mysql lock wait errno only", "mysql", driver({ errno: 1205 }), "lock_timeout"],
  ["mysql lock wait string errno", "mysql", driver({ errno: "1205" }), "lock_timeout"],
  ["mysql duplicate code", "mysql", driver({ code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: "Duplicate entry 'x' for key 'u'" }), "unique_violation"],
  ["mysql duplicate errno only", "mysql", driver({ errno: 1062 }), "unique_violation"],
  ["mysql sqlState 40001 alone is not guessed", "mysql", driver({ sqlState: "40001" }), "unknown"],
  ["mysql query timeout", "mysql", driver({ code: "ER_QUERY_TIMEOUT", errno: 3024 }), "unknown"],
  ["d1 SQLITE_BUSY code", "d1", driver({ code: "SQLITE_BUSY" }), "lock_timeout"],
  ["d1 SQLITE_LOCKED code", "d1", driver({ code: "SQLITE_LOCKED" }), "lock_timeout"],
  ["d1 busy errno", "d1", driver({ errno: 5 }), "lock_timeout"],
  ["d1 locked errno", "d1", driver({ errno: 6 }), "lock_timeout"],
  ["d1 database is locked message", "d1", new Error("database is locked"), "lock_timeout"],
  ["d1 SQLITE_BUSY message", "d1", new Error("D1_ERROR: SQLITE_BUSY: database is busy"), "lock_timeout"],
  ["d1 unique code", "d1", driver({ code: "SQLITE_CONSTRAINT_UNIQUE" }), "unique_violation"],
  ["d1 unique errno", "d1", driver({ code: 2067 }), "unique_violation"],
  ["d1 primary key code", "d1", driver({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" }), "unique_violation"],
  ["d1 primary key errno", "d1", driver({ errno: 1555 }), "unique_violation"],
  ["d1 unique message", "d1", new Error("D1_ERROR: UNIQUE constraint failed: secret_table.email: SQLITE_CONSTRAINT"), "unique_violation"],
  ["d1 foreign key message", "d1", new Error("FOREIGN KEY constraint failed"), "unknown"],
  ["d1 overloaded is retryable but unclassified", "d1", new Error("D1_ERROR: Overloaded"), "unknown"],
]

describe("classifyPersistenceFailure", () => {
  for (const [name, dialect, error, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      expect(classifyPersistenceFailure(error, dialect)).toBe(expected)
      expect(classifyPersistenceFailure(wrapped(error), dialect)).toBe(expected)
      expect(classifyPersistenceFailure(wrapped(wrapped(error)), dialect)).toBe(expected)
    })
  }

  it("is unknown for non-objects, empty objects and plain errors", () => {
    for (const dialect of ["postgresql", "mysql", "d1"] as const) {
      for (const value of [undefined, null, "40P01", 1213, {}, new Error("deadlock detected"), { code: {} }]) expect(classifyPersistenceFailure(value, dialect)).toBe("unknown")
    }
  })

  it("does not apply another dialect's codes", () => {
    expect(classifyPersistenceFailure(driver({ code: "40P01" }), "mysql")).toBe("unknown")
    expect(classifyPersistenceFailure(driver({ errno: 1213 }), "postgresql")).toBe("unknown")
    expect(classifyPersistenceFailure(driver({ errno: 1062 }), "d1")).toBe("unknown")
    expect(classifyPersistenceFailure(driver({ code: "SQLITE_BUSY" }), "postgresql")).toBe("unknown")
    expect(classifyPersistenceFailure(new Error("UNIQUE constraint failed: t.c"), "postgresql")).toBe("unknown")
  })

  it("a wrapper's own unrelated code does not hide the driver code", () => {
    expect(classifyPersistenceFailure({ code: "WRAPPER", cause: driver({ code: "40P01" }) }, "postgresql")).toBe("deadlock")
    expect(classifyPersistenceFailure({ code: "WRAPPER", errno: -1, cause: driver({ errno: 1205 }) }, "mysql")).toBe("lock_timeout")
  })

  it("walks the cause chain with a bound", () => {
    const nest = (depth: number): unknown => { let inner: unknown = driver({ code: "40P01" }); for (let i = 0; i < depth; i++) inner = { message: "wrapper", cause: inner }; return inner }
    expect(classifyPersistenceFailure(nest(5), "postgresql")).toBe("deadlock")
    expect(classifyPersistenceFailure(nest(6), "postgresql")).toBe("unknown")
    const cyclic: Record<string, unknown> = { message: "loop" }
    cyclic.cause = cyclic
    expect(classifyPersistenceFailure(cyclic, "postgresql")).toBe("unknown")
  })

  it("keeps the classification already on a framework error and never guesses for one without", () => {
    expect(classifyPersistenceFailure(new PersistenceError("x", undefined, "deadlock"), "postgresql")).toBe("deadlock")
    expect(classifyPersistenceFailure(new ConflictError("x", undefined, "unique_violation"), "mysql")).toBe("unique_violation")
    expect(classifyPersistenceFailure(new BusinessRuleError("x"), "postgresql")).toBe("unknown")
  })
})

describe("classification on normalized errors", () => {
  it("deadlock and serialization failure are retryable and classified", () => {
    const deadlock = normalizeDrizzleError(wrapped(driver({ code: "40P01" })), "postgresql")
    expect(deadlock).toBeInstanceOf(RetryablePersistenceError)
    expect((deadlock as RetryablePersistenceError).classification).toBe("deadlock")
    const serialization = normalizeDrizzleError(driver({ code: "40001" }), "postgresql")
    expect((serialization as RetryablePersistenceError).classification).toBe("serialization_failure")
    expect((normalizeDrizzleError(driver({ errno: 1213 }), "mysql") as RetryablePersistenceError).classification).toBe("deadlock")
    expect((normalizeDrizzleError(driver({ errno: 1205 }), "mysql") as RetryablePersistenceError).classification).toBe("lock_timeout")
    expect((normalizeDrizzleError(driver({ code: "SQLITE_BUSY" }), "d1") as RetryablePersistenceError).classification).toBe("lock_timeout")
    expect((normalizeDrizzleError(new Error("database is locked"), "d1") as RetryablePersistenceError).classification).toBe("lock_timeout")
  })

  it("unique violations are ConflictError carrying unique_violation", () => {
    for (const [dialect, fields] of [["postgresql", { code: "23505" }], ["mysql", { errno: 1062 }], ["d1", { code: "SQLITE_CONSTRAINT_UNIQUE" }]] as const) {
      const error = normalizeDrizzleError(wrapped(driver(fields)), dialect)
      expect(error).toBeInstanceOf(ConflictError)
      expect((error as ConflictError).classification).toBe("unique_violation")
    }
  })

  it("lock_not_available is a TimeoutError carrying lock_timeout; statement timeouts carry none", () => {
    const lock = normalizeDrizzleError(driver({ code: "55P03" }), "postgresql") as TimeoutError
    expect(lock).toBeInstanceOf(TimeoutError)
    expect(lock.classification).toBe("lock_timeout")
    expect((normalizeDrizzleError(driver({ code: "57014" }), "postgresql") as TimeoutError).classification).toBeUndefined()
  })

  it("an unrecognised failure is a PersistenceError classified unknown", () => {
    const error = normalizeDrizzleError(wrapped(new Error(SECRET)), "postgresql") as PersistenceError
    expect(error).toBeInstanceOf(PersistenceError)
    expect(error.classification).toBe("unknown")
    expect(normalizeDrizzleError(driver({ code: "23503" }), "postgresql")).toBeInstanceOf(BusinessRuleError)
  })

  it("a D1 primary-key violation is a ConflictError classified unique_violation, by code, errno or message", () => {
    for (const source of [driver({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" }), driver({ errno: 1555 }), wrapped(driver({ code: "SQLITE_CONSTRAINT_PRIMARYKEY", message: "UNIQUE constraint failed: secret_table.id" })), new Error("D1_ERROR: UNIQUE constraint failed: secret_table.id: SQLITE_CONSTRAINT")]) {
      const error = normalizeDrizzleError(source, "d1") as ConflictError
      expect(error).toBeInstanceOf(ConflictError)
      expect(error.classification).toBe("unique_violation")
      expect(JSON.stringify([error.message, error.details, error.safeMetadata])).not.toMatch(/secret_table|UNIQUE constraint|hunter2|SELECT/)
      expect(isUniqueViolation(source, "d1")).toBe(true)
    }
  })

  it("a PostgreSQL or MySQL error carrying a SQLite primary-key code is not mapped to a conflict", () => {
    expect(normalizeDrizzleError(driver({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" }), "postgresql")).not.toBeInstanceOf(ConflictError)
    expect(normalizeDrizzleError(driver({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" }), "mysql")).not.toBeInstanceOf(ConflictError)
  })

  it("no driver detail reaches message, details, safe metadata or JSON", () => {
    const inputs: [DrizzleDialect, Record<string, unknown>][] = [
      ["postgresql", { code: "40P01", detail: "hunter2", constraint: "secret_idx" }], ["postgresql", { code: "23505", detail: "hunter2" }],
      ["postgresql", { code: "55P03" }], ["mysql", { errno: 1213, sqlMessage: SECRET }], ["mysql", { errno: 1062, sqlMessage: "Duplicate entry 'hunter2' for key 'secret_idx'" }],
      ["d1", { code: "SQLITE_BUSY" }], ["postgresql", {}],
    ]
    for (const [dialect, fields] of inputs) {
      const error = normalizeDrizzleError(wrapped(driver(fields)), dialect)
      const text = JSON.stringify([error.message, error.safeMessage, error.safeMetadata, error.details, (error as { classification?: string }).classification])
      expect(text).not.toMatch(/hunter2|secret|SELECT|Failed query/i)
      expect(error.cause).toBeUndefined()
    }
  })

  it("COMMIT-time rollback keeps the classification", () => {
    const pg = classifyTransactionFailure(wrapped(driver({ code: "40001" })), "postgresql", true)
    expect(pg).toBeInstanceOf(TransactionRolledBackError)
    expect((pg as TransactionRolledBackError).classification).toBe("serialization_failure")
    const my = classifyTransactionFailure(driver({ errno: 1213 }), "mysql", true)
    expect((my as TransactionRolledBackError).classification).toBe("deadlock")
    expect((classifyTransactionFailure(driver({ code: "40P01" }), "postgresql", false) as RetryablePersistenceError).classification).toBe("deadlock")
    expect(classifyTransactionFailure(new FrameworkCoreError("x", "CONFLICT"), "postgresql", false)).toBeInstanceOf(FrameworkCoreError)
  })
})

describe("core error classification field", () => {
  it("defaults to unknown on PersistenceError, RetryablePersistenceError and TransactionRolledBackError", () => {
    expect(new PersistenceError().classification).toBe("unknown")
    expect(new RetryablePersistenceError().classification).toBe("unknown")
    expect(new TransactionRolledBackError().classification).toBe("unknown")
    expect(new TransactionRolledBackError("m", undefined, "deadlock").classification).toBe("deadlock")
    expect(new ConflictError().classification).toBeUndefined()
    expect(new TimeoutError().classification).toBeUndefined()
  })
})
