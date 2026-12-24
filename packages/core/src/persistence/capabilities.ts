import type { FieldEncryption } from "../encryption/fieldEncryption"
export interface PersistenceCapabilities {
  interactiveTransactions: boolean
  atomicBatch: boolean
  atomicBatchScope?: "unscoped" | "tenant-scoped"
  atomicBatchIdempotency?: boolean
  atomicBatchCacheGeneration?: boolean
  /** The provider implements `executeSemanticAtomicBatch` (see `SemanticAtomicBatchProvider`). */
  semanticAtomicBatch?: boolean
  /** An atomic batch links an audit record that asks for it (`link: "transaction"`) into its chain. Without it such a record is refused. */
  auditInlineLink?: boolean
  /**
   * The provider's repositories apply the entity's durable field codecs: values are encoded on write and decoded on read
   * (`withDurableCodecs`). An entity with codec fields is refused on a provider that does not declare it.
   */
  durableCodecs?: boolean
  /**
   * The provider's repositories encrypt and decrypt the entity's `encrypted` fields with this. An entity with encrypted
   * fields is refused on a provider without it. Views derived from the provider carry it.
   */
  fieldEncryption?: FieldEncryption
  returningInsert: boolean
  readSessions: boolean
  jsonQueries: boolean
  exactDecimal: boolean
  persistentConnection: boolean
  conditionalAbacUpdate?: boolean
  /** The provider enforces TransactionOptions.timeoutMs inside the database. */
  transactionTimeouts?: boolean
  maxBindParams?: number
  maxStatementBytes?: number
  maxBatchItems?: number
  maxPageSize?: number
  execution?: Readonly<Partial<Record<PersistenceExecutionCapability, CapabilityClaim>>>
}

export type CapabilityClaimStatus = "proven" | "unsupported" | "experimental"
export type PersistenceExecutionCapability = "transaction.interactive" | "transaction.savepoint" | "transaction.atomicBatch" | "locking.pessimistic" | "bulk.versioned.atomic" | "bulk.versioned.partial" | "read.streaming" | "read.boundedPagedScan"
/**
 * A provider's declaration. `status` is a declaration only: proof of a guarantee is a verified certificate set
 * (`verifyCertificateSet`, `assertCertifiedOperations` in `@xonava/core/bootstrap`).
 */
export interface CapabilityClaim {
  readonly status: CapabilityClaimStatus
}
