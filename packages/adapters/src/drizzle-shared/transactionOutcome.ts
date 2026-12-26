import { ConfigurationError, FrameworkCoreError, TimeoutError, TransactionRolledBackError } from "@xonava/core/domain"
import { assertIoActive, type IoContext } from "@xonava/core/operation"
import { classifyPersistenceFailure, normalizeDrizzleError, type DrizzleDialect } from "./errors"

function machineCode(error: unknown): string | number | undefined {
  let current = error
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>
    const code = record.code ?? record.errno
    if (typeof code === "string" || typeof code === "number") return code
    current = record.cause
  }
  return undefined
}

/** Engine codes for which the database guarantees the whole transaction was rolled back. */
function isDefiniteRollback(code: string | number | undefined, dialect: DrizzleDialect): boolean {
  if (dialect === "postgresql") return code === "40001" || code === "40P01"
  if (dialect === "mysql") return code === "ER_LOCK_DEADLOCK" || code === 1213
  return false
}

function isStatementTimeout(code: string | number | undefined, dialect: DrizzleDialect): boolean {
  if (dialect === "postgresql") return code === "57014"
  if (dialect === "mysql") return code === "ER_QUERY_TIMEOUT" || code === 3024
  return false
}

/**
 * Classifies a failed interactive transaction (docs/spec/transactions-and-occ.md):
 * - a failure after the callback completed is a COMMIT failure: definite
 *   rollbacks become TransactionRolledBackError (safe to re-run), anything
 *   else keeps an unknown outcome and is never reported as rolled back;
 * - statement timeouts become TIMEOUT;
 * - raw driver errors are always normalized so SQL and provider text never escape.
 */
export function classifyTransactionFailure(error: unknown, dialect: DrizzleDialect, callbackCompleted: boolean): FrameworkCoreError {
  const code = machineCode(error)
  if (callbackCompleted && isDefiniteRollback(code, dialect)) return new TransactionRolledBackError("The transaction was rolled back at commit", { dialect, providerCode: String(code) }, classifyPersistenceFailure(error, dialect))
  if (error instanceof FrameworkCoreError) return error
  if (isStatementTimeout(code, dialect)) return transactionTimeoutError(dialect, code, !callbackCompleted)
  return normalizeDrizzleError(error, dialect)
}

/**
 * TimeoutError for a transaction that exceeded its deadline. `rolledBack` is true only when the
 * timeout struck before COMMIT was sent, so the database certainly rolled the transaction back;
 * otherwise the commit outcome is unknown. A TimeoutError is never a RetryablePersistenceError, so
 * neither case is re-run automatically.
 */
export function transactionTimeoutError(dialect: DrizzleDialect, providerCode: string | number | undefined, rolledBack: boolean): TimeoutError {
  return new TimeoutError("The database transaction exceeded its deadline", {
    dialect,
    ...(providerCode !== undefined ? { providerCode: String(providerCode) } : {}),
    transactionOutcome: rolledBack ? "rolled_back" : "unknown",
  })
}

/** Largest statement timeout accepted, in milliseconds (PostgreSQL limit is INT_MAX). */
export const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647

/** `TransactionOptions.timeoutMs`, or a refusal: a value that would be rounded or cut off is a mistake of the caller. */
export function validateTransactionTimeout(timeoutMs: unknown): number | undefined {
  if (timeoutMs === undefined) return undefined
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_STATEMENT_TIMEOUT_MS) throw new ConfigurationError(`Transaction timeoutMs must be an integer from 1 to ${MAX_STATEMENT_TIMEOUT_MS}. Fix: pass whole milliseconds, or leave it out.`)
  return timeoutMs
}

export function statementTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return 1
  return Math.min(Math.floor(timeoutMs), MAX_STATEMENT_TIMEOUT_MS)
}

const wallClock = Object.freeze({ now: (): Date => new Date() })

/**
 * Fails with the framework's CancelledError or TimeoutError before a transaction opens when its `io` is already aborted or past
 * its deadline. Core's guard does the same for every call that reaches a provider through an operation; this keeps the adapter
 * honest when it is called directly.
 */
export function assertTransactionIoActive(io: IoContext | undefined): void {
  assertIoActive(io, wallClock)
}

/**
 * The timeout the database must enforce for a transaction: the smaller of `TransactionOptions.timeoutMs` and what is left of
 * `io.deadline`, never below 1 ms. Callers pass `io` only when the provider enforces transaction timeouts in the database.
 */
export function effectiveTransactionTimeoutMs(timeoutMs: number | undefined, io: IoContext | undefined): number | undefined {
  if (io?.deadline === undefined) return timeoutMs
  const remaining = Math.max(1, Math.floor(io.deadline.expiresAt.getTime() - wallClock.now().getTime()))
  return timeoutMs === undefined ? remaining : Math.min(timeoutMs, remaining)
}
