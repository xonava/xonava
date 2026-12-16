import { ConfigurationError } from "../domain/errors.js"
export type ReadConsistency = "strong" | "session" | "eventual"
/**
 * Every class a datasource can prove or a read can ask for. `transaction` is read-your-writes inside the current
 * operation transaction; `bounded-stale` is a read that may lag the primary by at most a declared bound.
 */
export type ReadConsistencyClass = ReadConsistency | "transaction" | "bounded-stale"
/** Upper bound for `maxLagMs` (seven days): a larger bound is indistinguishable from `eventual` and is refused as a typo. */
export const MAX_BOUNDED_STALE_LAG_MS = 7 * 24 * 60 * 60 * 1000
/**
 * A bounded-stale read. `maxLagMs` is the most the serving source may trail the primary. When no replica can prove the bound
 * the read is refused, unless `fallbackToPrimary` is `true`: only then may the primary serve it.
 */
export interface BoundedStaleDeclaration {
  readonly class: "bounded-stale"
  readonly maxLagMs: number
  readonly fallbackToPrimary?: boolean
}
/** What a read declares. The bare string `"bounded-stale"` is not a declaration: a bound is required. */
export type ReadConsistencyDeclaration = ReadConsistency | "transaction" | BoundedStaleDeclaration
export interface NormalizedReadConsistency {
  readonly class: ReadConsistencyClass
  readonly maxLagMs?: number
  readonly fallbackToPrimary: boolean
}
/**
 * What served a read, reported back to the caller of a read that declared a class. `topology` is where the rows came from;
 * `effective` is the class the source proved; `lagMs` is the worst-case lag proved for a `bounded-stale` read (zero on a primary);
 * `fellBackToPrimary` is set when a replica could not prove the bound and the declaration allowed the primary.
 */
export interface ReadSourceReport {
  readonly topology: "primary" | "replica"
  readonly effective: ReadConsistencyClass
  readonly lagMs?: number
  readonly fellBackToPrimary: boolean
}
export type MultiSourceConsistency =
  | { readonly kind: "eventual" }
  | { readonly kind: "bounded-staleness"; readonly maxStalenessMs: number }
  | { readonly kind: "application-defined-snapshot"; readonly coordinatorKey: string; readonly snapshotTokenFormat: string }

export type ReadConsistencyRefusalReason =
  | "no-transaction"
  | "transaction-source-unavailable"
  | "source-not-proven"
  | "no-source"
  | "lag-unknown"
  | "lag-exceeded"
const READ_CONSISTENCY_REMEDY: Readonly<Record<ReadConsistencyRefusalReason, string>> = Object.freeze({
  "no-transaction": "run the read inside an operation transaction, or declare a class that does not need one (strong, session, eventual).",
  "transaction-source-unavailable": "read from the datasource that holds the transaction, and bind it as a primary that proves transaction reads.",
  "source-not-proven": "bind a datasource that proves this class (a primary proves strong, session and eventual), or declare a class the bound datasources prove.",
  "no-source": "bind at least one readable datasource to the runtime.",
  "lag-unknown": "give the replica a lag port that reports its replication lag, or read from the primary.",
  "lag-exceeded": "raise maxLagMs, set fallbackToPrimary: true, or read from the primary.",
})
/** A read declared a class that no configured source can prove. Reads fail closed with this error instead of degrading. */
export class ReadConsistencyUnprovableError extends ConfigurationError {
  readonly requested: ReadConsistencyClass
  readonly reason: ReadConsistencyRefusalReason
  constructor(requested: ReadConsistencyClass, reason: ReadConsistencyRefusalReason, detail?: string) {
    super(`Read refused: consistency "${requested}" is not proven for the selected datasource (${reason}${detail ? `: ${detail}` : ""}), and a read never degrades to a weaker class. Fix: ${READ_CONSISTENCY_REMEDY[reason]}`)
    this.requested = requested
    this.reason = reason
  }
}

const SIMPLE_CLASSES: ReadonlySet<unknown> = new Set(["strong", "session", "eventual", "transaction"])
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
function isBoundedStaleDeclaration(value: unknown): value is BoundedStaleDeclaration {
  if (!isPlainRecord(value) || value.class !== "bounded-stale") return false
  for (const key of Object.keys(value)) if (key !== "class" && key !== "maxLagMs" && key !== "fallbackToPrimary") return false
  if (!Object.hasOwn(value, "maxLagMs")) return false
  const { maxLagMs, fallbackToPrimary } = value
  if (typeof maxLagMs !== "number" || !Number.isSafeInteger(maxLagMs) || maxLagMs < 0 || maxLagMs > MAX_BOUNDED_STALE_LAG_MS) return false
  return fallbackToPrimary === undefined || typeof fallbackToPrimary === "boolean"
}
/** Whether `value` is a well-formed declaration: a known class, or a bounded-stale object with a valid bound. */
export function isReadConsistencyDeclaration(value: unknown): value is ReadConsistencyDeclaration {
  return SIMPLE_CLASSES.has(value) || isBoundedStaleDeclaration(value)
}
/** Validates a declaration (including one that arrived through a cast or JSON) and returns its normal form. */
export function normalizeReadConsistency(declaration: unknown): NormalizedReadConsistency {
  if (typeof declaration === "string" && SIMPLE_CLASSES.has(declaration)) return Object.freeze({ class: declaration as ReadConsistencyClass, fallbackToPrimary: false })
  if (isBoundedStaleDeclaration(declaration)) return Object.freeze({ class: "bounded-stale" as const, maxLagMs: declaration.maxLagMs, fallbackToPrimary: declaration.fallbackToPrimary === true })
  throw new ConfigurationError("Read consistency declaration refused: it is neither a known class nor a well-formed bounded-stale object. Fix: use strong, session, eventual or transaction, or { class: \"bounded-stale\", maxLagMs: <integer>, fallbackToPrimary?: boolean }.")
}
export function assertReadConsistencySupported(requested: ReadConsistency, proven: readonly ReadConsistency[]): void {
  if (!proven.includes(requested)) throw new ConfigurationError(`Read refused: consistency "${requested}" is not proven for the selected datasource topology, and a read never degrades to a weaker class. Fix: bind a datasource that proves ${requested}, or declare a class the bound datasources prove.`)
}
