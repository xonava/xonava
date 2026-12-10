import { ConfigurationError } from "../domain/errors.js"
import { normalizeReadConsistency, ReadConsistencyUnprovableError, type MultiSourceConsistency, type NormalizedReadConsistency, type ReadConsistencyDeclaration } from "../query/readConsistency.js"
import type { DatasourceCapabilities, DatasourceKey } from "../persistence/datasource.js"
import { assertDatasourceReadCapabilities } from "../persistence/readSource.js"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity.js"

export interface ReadModelSource { readonly source: DatasourceKey; readonly capabilities: DatasourceCapabilities }
export interface ReadModelDefinition {
  readonly key: string
  readonly sources?: readonly ReadModelSource[]
  readonly consistency?: MultiSourceConsistency
  /**
   * The class this read model's reads declare: `strong`, `session`, `transaction`, `eventual`, or
   * `{ class: "bounded-stale", maxLagMs, fallbackToPrimary? }`. Omitted, the compiled definition carries none: a single-source model reads
   * `strong` as before and a multi-source model declares no per-read class. At least one declared source must be able to prove it.
   */
  readonly read?: ReadConsistencyDeclaration
}
export interface CompiledReadModelDefinition {
  readonly key: string
  readonly sources: readonly ReadModelSource[]
  readonly consistency: MultiSourceConsistency | "strong"
  /** Present only when the definition declared `read`; an absent class means `strong`, unchecked, as before. */
  readonly read?: NormalizedReadConsistency
}

function assertProvableBySomeSource(read: NormalizedReadConsistency, sources: readonly ReadModelSource[], key: string): void {
  const proves = sources.some(({ capabilities }) => {
    const topology = assertDatasourceReadCapabilities(capabilities, undefined, true)
    if (!capabilities.readConsistency.includes(read.class)) return false
    if (read.class === "transaction") return topology === "primary" && capabilities.localTransactions
    if (read.class === "strong" || read.class === "session") return topology === "primary"
    return true
  })
  if (!proves) throw new ReadConsistencyUnprovableError(read.class, "source-not-proven", `no source of read model '${key}' proves it`)
}

export function defineReadModelDefinition(definition: ReadModelDefinition): CompiledReadModelDefinition {
  if (!definition.key?.trim()) throw new ConfigurationError("Read model key must be non-empty.")
  const sources = definition.sources?.length ? [...definition.sources] : [{ source: "primary" as DatasourceKey, capabilities: { readConsistency: ["strong" as const], writable: true, localTransactions: true } }]
  if (new Set(sources.map(item => item.source)).size !== sources.length) throw new ConfigurationError(`Read model '${definition.key}' has duplicate sources.`)
  if (sources.length > 1 && !definition.consistency) throw new ConfigurationError(`Multi-source read model '${definition.key}' must declare consistency semantics.`)
  // A declared class is proven against the sources at definition time. An omitted one is not: it is today's behavior, and an
  // existing definition must keep loading unchanged.
  const declared = definition.read !== undefined ? normalizeReadConsistency(definition.read) : undefined
  if (declared !== undefined) assertProvableBySomeSource(declared, sources, definition.key)
  return cloneAndFreezeDefinition({ key: definition.key, sources, consistency: sources.length === 1 ? "strong" as const : definition.consistency!, ...(declared ? { read: declared } : {}) })
}
