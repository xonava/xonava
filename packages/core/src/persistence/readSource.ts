import { ConfigurationError } from "../domain/errors.js"
import { systemClock, type Clock } from "../kernel/clock.js"
import { assertIoActive, type IoContext } from "../operation/deadline.js"
import { normalizeReadConsistency, ReadConsistencyUnprovableError, type NormalizedReadConsistency, type ReadConsistencyClass, type ReadConsistencyDeclaration, type ReadConsistencyRefusalReason, type ReadSourceReport } from "../query/readConsistency.js"
import type { DatasourceCapabilities, DatasourceKey, DatasourceTopology } from "./datasource.js"

/**
 * What a source reports about how far it trails the primary. `lagMs` was measured at `observedAtMs` (epoch milliseconds);
 * the age of the measurement counts toward the lag, so a stale reading cannot prove a tight bound. `unknown` proves nothing.
 */
export type SourceLagReading =
  | { readonly kind: "lag"; readonly lagMs: number; readonly observedAtMs: number }
  | { readonly kind: "unknown" }

/**
 * The port an adapter implements to report replication lag. A primary needs none: its lag is zero by definition. Like every
 * I/O port it takes an optional trailing `io`; an aborted or expired `io` fails before the read.
 */
export interface SourceLagPort {
  readLag(io?: IoContext): Promise<SourceLagReading>
}

/** One configured source a read may be served from. A replica must carry a `lag` port to prove `bounded-stale`. */
export interface ReadSourceCandidate {
  readonly source: DatasourceKey
  readonly capabilities: DatasourceCapabilities
  readonly lag?: SourceLagPort
}

/** The operation transaction a read runs inside, supplied by trusted infrastructure: the source that holds it. */
export interface ReadTransactionState {
  readonly source: DatasourceKey
}

export interface ReadSourceSelection {
  readonly source: DatasourceKey
  readonly requested: ReadConsistencyClass
  /** The class the source proves for this read: `transaction` when a weaker request was promoted inside a transaction. */
  readonly effective: ReadConsistencyClass
  readonly topology: DatasourceTopology
  /** Worst-case lag at selection time, for a `bounded-stale` read served by a replica. */
  readonly lagMs?: number
  /** A weaker class was promoted to `transaction` because the read ran inside an operation transaction. */
  readonly promoted: boolean
  /** A `bounded-stale` read no replica could prove was served by the primary because the declaration allowed it. */
  readonly fellBackToPrimary: boolean
  readonly selectedAtMs: number
  /** After this instant a replica selection no longer proves its bound. */
  readonly expiresAtMs?: number
}

const issued = new WeakSet<object>()
/** Whether `value` is a selection issued by `selectReadSource`. A literal, a spread copy, a JSON round trip or a cast is not. */
export function isReadSourceSelection(value: unknown): value is ReadSourceSelection {
  return typeof value === "object" && value !== null && issued.has(value)
}
export function assertReadSourceSelection(value: unknown): asserts value is ReadSourceSelection {
  if (!isReadSourceSelection(value)) throw new ConfigurationError("Read source selection refused: it was not issued by core, so its consistency proof cannot be trusted. Fix: obtain the selection from the persistence router (resolveRead), never build it by hand.")
}

const KNOWN_CLASSES: ReadonlySet<string> = new Set(["strong", "session", "eventual", "transaction", "bounded-stale"])

export function topologyOf(capabilities: DatasourceCapabilities): DatasourceTopology {
  const topology = capabilities.topology ?? (capabilities.writable ? "primary" : "replica")
  if (topology !== "primary" && topology !== "replica") throw new ConfigurationError("datasource topology must be primary or replica")
  if (topology === "replica" && capabilities.writable) throw new ConfigurationError("Datasource declaration refused: a writable datasource cannot be a replica, because a replica only follows a primary. Fix: declare topology \"primary\", or mark the datasource read-only.")
  return topology
}

/** Validates the proven classes of a source; a replica cannot prove what only a primary can. */
export function assertDatasourceReadCapabilities(capabilities: DatasourceCapabilities, lag: SourceLagPort | undefined, lagProvidedAtRuntime = false): DatasourceTopology {
  const topology = topologyOf(capabilities)
  if (!Array.isArray(capabilities.readConsistency)) throw new ConfigurationError("datasource readConsistency must be an array")
  for (const proven of capabilities.readConsistency) if (!KNOWN_CLASSES.has(proven)) throw new ConfigurationError(`Datasource declaration refused: it names an unknown read consistency class "${String(proven)}". Fix: use strong, session, eventual, transaction or bounded-stale.`)
  if (topology === "replica") {
    for (const forbidden of ["strong", "session", "transaction"] as const) {
      if (capabilities.readConsistency.includes(forbidden)) throw new ConfigurationError(`Datasource declaration refused: a replica cannot prove ${forbidden} read consistency, because it may lag its primary. Fix: remove ${forbidden} from the replica readConsistency, or declare the datasource a primary.`)
    }
    if (capabilities.readConsistency.includes("bounded-stale") && lag === undefined && !lagProvidedAtRuntime) throw new ConfigurationError("A replica that proves bounded-stale reads must provide a lag port that reports its replication lag")
  } else if (capabilities.readConsistency.includes("transaction") && !capabilities.localTransactions) {
    throw new ConfigurationError("Datasource declaration refused: without local transactions it cannot prove transaction reads. Fix: remove transaction from readConsistency, or declare localTransactions: true if the datasource has them.")
  }
  if (lag !== undefined && typeof lag.readLag !== "function") throw new ConfigurationError("The lag port must implement readLag")
  return topology
}

type LagProof = { readonly proved: true; readonly lagMs: number } | { readonly proved: false; readonly reason: "lag-unknown" | "lag-exceeded" }

/** Reads a source's lag and decides whether it is within `maxLagMs`. A port failure, a malformed reading or a future timestamp is `lag-unknown`. */
async function proveLag(port: SourceLagPort | undefined, maxLagMs: number, clock: Clock, io: IoContext | undefined): Promise<LagProof> {
  if (port === undefined) return { proved: false, reason: "lag-unknown" }
  assertIoActive(io, clock)
  let reading: SourceLagReading
  try {
    reading = await (io === undefined ? port.readLag() : port.readLag(io))
  } catch {
    // A cancellation or an expired deadline is the caller's outcome, not an unknown lag.
    assertIoActive(io, clock)
    return { proved: false, reason: "lag-unknown" }
  }
  assertIoActive(io, clock)
  const nowMs = clock.now().getTime()
  if (typeof reading !== "object" || reading === null || reading.kind !== "lag") return { proved: false, reason: "lag-unknown" }
  const { lagMs, observedAtMs } = reading
  if (typeof lagMs !== "number" || typeof observedAtMs !== "number" || !Number.isFinite(lagMs) || lagMs < 0 || !Number.isFinite(observedAtMs) || observedAtMs > nowMs) return { proved: false, reason: "lag-unknown" }
  const effective = lagMs + (nowMs - observedAtMs)
  return effective <= maxLagMs ? { proved: true, lagMs: effective } : { proved: false, reason: "lag-exceeded" }
}

export interface SelectReadSourceArgs {
  readonly declaration: ReadConsistencyDeclaration
  readonly candidates: readonly ReadSourceCandidate[]
  /** Present when the read runs inside an operation transaction. */
  readonly transaction?: ReadTransactionState
  readonly clock?: Clock
  readonly io?: IoContext
}

function seal(selection: ReadSourceSelection): ReadSourceSelection {
  const sealed = Object.freeze({ ...selection })
  issued.add(sealed)
  return sealed
}

/**
 * Chooses the source that serves a read and proves its declared class, or refuses with `ReadConsistencyUnprovableError`.
 *
 * - `strong` and `session`: a primary that lists the class.
 * - `transaction`: the source that holds the current operation transaction; no transaction is a refusal.
 * - `eventual`: a replica that lists `eventual` (in declared order), else a primary that lists it.
 * - `bounded-stale`: a replica whose lag port reports a lag, plus the age of that reading, within `maxLagMs`. When none
 *   can, the primary serves it only if the declaration says `fallbackToPrimary: true`; otherwise the read is refused. A
 *   deployment with no replica at all is served by its primary (lag zero) without a fallback.
 * - Inside a transaction every class is promoted to `transaction`: only the source holding the transaction can show the
 *   operation its own writes, so a weaker class never reads a replica there.
 *
 * The result is registered with core: only a selection returned from here is accepted by `isReadSourceSelection`.
 */
export async function selectReadSource(args: SelectReadSourceArgs): Promise<ReadSourceSelection> {
  const clock = args.clock ?? systemClock
  const wanted: NormalizedReadConsistency = normalizeReadConsistency(args.declaration)
  const requested = wanted.class
  const seen = new Set<string>()
  const topologies = new Map<DatasourceKey, DatasourceTopology>()
  for (const candidate of args.candidates) {
    if (seen.has(candidate.source)) throw new ConfigurationError(`Read source candidate ${candidate.source} is listed twice, so a read could pick either. Fix: list each source key once.`)
    seen.add(candidate.source)
    topologies.set(candidate.source, assertDatasourceReadCapabilities(candidate.capabilities, candidate.lag))
  }
  const lists = (candidate: ReadSourceCandidate, proven: ReadConsistencyClass): boolean => candidate.capabilities.readConsistency.includes(proven)
  const topology = (candidate: ReadSourceCandidate): DatasourceTopology => topologies.get(candidate.source)!
  const done = (candidate: ReadSourceCandidate, extra: Partial<ReadSourceSelection> & { effective: ReadConsistencyClass }): ReadSourceSelection =>
    seal({ source: candidate.source, requested, topology: topology(candidate), promoted: false, fellBackToPrimary: false, selectedAtMs: clock.now().getTime(), ...extra })
  assertIoActive(args.io, clock)

  if (args.transaction !== undefined) {
    const holder = args.candidates.find(candidate => candidate.source === args.transaction!.source)
    if (holder === undefined || topology(holder) !== "primary" || !lists(holder, "transaction") || !holder.capabilities.localTransactions) {
      throw new ReadConsistencyUnprovableError(requested, "transaction-source-unavailable", "no candidate proves transaction reads on the source that holds the transaction")
    }
    return done(holder, { effective: "transaction", promoted: requested !== "transaction" })
  }
  if (requested === "transaction") throw new ReadConsistencyUnprovableError(requested, "no-transaction", "the read is not inside an operation transaction")

  const primaries = args.candidates.filter(candidate => topology(candidate) === "primary")
  const replicas = args.candidates.filter(candidate => topology(candidate) === "replica")
  const refuse = (reason: ReadConsistencyRefusalReason): never => { throw new ReadConsistencyUnprovableError(requested, reason) }

  if (requested === "strong" || requested === "session") {
    const primary = primaries.find(candidate => lists(candidate, requested))
    return primary === undefined ? refuse(args.candidates.length === 0 ? "no-source" : "source-not-proven") : done(primary, { effective: requested })
  }
  if (requested === "eventual") {
    const chosen = replicas.find(candidate => lists(candidate, "eventual")) ?? primaries.find(candidate => lists(candidate, "eventual"))
    return chosen === undefined ? refuse(args.candidates.length === 0 ? "no-source" : "source-not-proven") : done(chosen, { effective: "eventual" })
  }

  // bounded-stale
  const maxLagMs = wanted.maxLagMs!
  const participating = replicas.filter(candidate => lists(candidate, "bounded-stale"))
  let exceeded = false
  for (const replica of participating) {
    const proof = await proveLag(replica.lag, maxLagMs, clock, args.io)
    if (proof.proved) return done(replica, { effective: "bounded-stale", lagMs: proof.lagMs, expiresAtMs: clock.now().getTime() + (maxLagMs - proof.lagMs) })
    if (proof.reason === "lag-exceeded") exceeded = true
  }
  const primary = primaries.find(candidate => lists(candidate, "bounded-stale"))
  if (primary !== undefined && (participating.length === 0 || wanted.fallbackToPrimary)) {
    return done(primary, { effective: "bounded-stale", lagMs: 0, fellBackToPrimary: participating.length > 0 })
  }
  if (participating.length === 0) return refuse(args.candidates.length === 0 ? "no-source" : "source-not-proven")
  return refuse(exceeded ? "lag-exceeded" : "lag-unknown")
}

/** The report of a selection: what a caller may be told about the source that served its read. */
export function reportReadSourceSelection(selection: ReadSourceSelection): ReadSourceReport {
  return Object.freeze({ topology: selection.topology, effective: selection.effective, ...(selection.lagMs !== undefined ? { lagMs: selection.lagMs } : {}), fellBackToPrimary: selection.fellBackToPrimary })
}

/** The read side of one repository: what the connection it wraps can prove. */
export interface RepositoryReadSource {
  readonly topology: DatasourceTopology
  /** Exactly the classes proven, outside a transaction; `transaction` is never listed, it follows from the transaction. */
  readonly proves: readonly ReadConsistencyClass[]
  readonly lag?: SourceLagPort
}
/** Today's behavior: a repository proves `strong` only, until its provider is configured with a read source. */
export const DEFAULT_REPOSITORY_READ_SOURCE: RepositoryReadSource = Object.freeze({ topology: "primary" as const, proves: Object.freeze(["strong" as const]) })
/** A primary connection: serves every class but `transaction` (which only a transaction proves). Its lag is zero by definition. */
export function primaryReadSource(): RepositoryReadSource {
  return Object.freeze({ topology: "primary" as const, proves: Object.freeze(["strong", "session", "eventual", "bounded-stale"] as const) })
}
/** A replica connection: `eventual`, and `bounded-stale` when its lag port reports a lag within the bound. */
export function replicaReadSource(lag: SourceLagPort): RepositoryReadSource {
  return Object.freeze({ topology: "replica" as const, proves: Object.freeze(["eventual", "bounded-stale"] as const), lag })
}

export function assertRepositoryReadSource(source: RepositoryReadSource | undefined): RepositoryReadSource {
  if (source === undefined) return DEFAULT_REPOSITORY_READ_SOURCE
  if (typeof source !== "object" || source === null || !Array.isArray(source.proves)) throw new ConfigurationError("Repository read source refused: it is not an object with a proves list. Fix: pass { proves: [...], topology } describing the repository datasource.")
  for (const proven of source.proves) if (!KNOWN_CLASSES.has(proven)) throw new ConfigurationError(`Repository read source refused: it declares an unknown class "${String(proven)}". Fix: use strong, session, eventual or bounded-stale.`)
  if (source.proves.includes("transaction")) throw new ConfigurationError("Repository read source refused: it lists transaction, which only a real operation transaction can prove. Fix: remove transaction from proves.")
  assertDatasourceReadCapabilities({ readConsistency: source.proves, topology: source.topology, writable: source.topology === "primary", localTransactions: false }, source.lag)
  return source
}

/**
 * The repository-level gate: refuses a read whose declared class the repository's source cannot prove. Inside a transaction a
 * primary repository serves every class from the transaction's connection (promotion); a replica never claims `transaction`.
 * `fallbackToPrimary` has no effect here: a repository is bound to one source, so there is no primary to fall back to.
 * Returns what served the read, so a caller can report it.
 */
export async function assertRepositoryReadConsistency(declaration: ReadConsistencyDeclaration, source: RepositoryReadSource, context: { readonly inTransaction: boolean; readonly clock?: Clock; readonly io?: IoContext }): Promise<ReadSourceReport> {
  const wanted = normalizeReadConsistency(declaration)
  const requested = wanted.class
  if (context.inTransaction) {
    if (source.topology !== "primary") throw new ReadConsistencyUnprovableError(requested, "transaction-source-unavailable", "a replica cannot show the transaction its own writes")
    return Object.freeze({ topology: "primary" as const, effective: "transaction" as const, fellBackToPrimary: false })
  }
  if (requested === "transaction") throw new ReadConsistencyUnprovableError(requested, "no-transaction", "the repository is not inside an operation transaction")
  if (!source.proves.includes(requested)) throw new ReadConsistencyUnprovableError(requested, "source-not-proven")
  if (source.topology === "primary") return Object.freeze({ topology: "primary" as const, effective: requested, ...(requested === "bounded-stale" ? { lagMs: 0 } : {}), fellBackToPrimary: false })
  if (requested !== "bounded-stale") return Object.freeze({ topology: "replica" as const, effective: requested, fellBackToPrimary: false })
  const proof = await proveLag(source.lag, wanted.maxLagMs!, context.clock ?? systemClock, context.io)
  if (!proof.proved) throw new ReadConsistencyUnprovableError(requested, proof.reason)
  return Object.freeze({ topology: "replica" as const, effective: requested, lagMs: proof.lagMs, fellBackToPrimary: false })
}
