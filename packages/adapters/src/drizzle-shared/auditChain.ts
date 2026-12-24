import type { Table } from "drizzle-orm"
import { activateAuditChain, chainAuditRecords, exportAuditChain, publishAuditCheckpoints, verifyAuditChain, type AuditAnchorSink, type AuditChainerOptions, type AuditChainResult, type AuditChainWriter, type AuditCheckpoint, type AuditKeyring, type AuditVerification, type AuditVerifyOptions } from "@xonava/core/events"
import { classifyPersistenceFailure } from "./errors"
import { createDrizzleAuditChainStore, type DrizzleAuditChainDialect, type DrizzleAuditChainStore } from "./auditChainStore"

/**
 * The tamper-evident audit chain over one audit table (docs/spec/audit-chain.md): link committed records, verify, publish checkpoints
 * and export. It reads and writes the table with the credentials the database handle holds; it never holds a key beyond the keyring.
 */
export interface DrizzleAuditChain {
  /** Links sealed, committed records into their scope's chain. Safe to run from several processes at once. */
  link(options?: AuditChainerOptions): Promise<AuditChainResult>
  /** Recomputes every seal and link. Read-only. Pass anchors (from `publishCheckpoints`) to detect deleted newest records. */
  verify(options?: AuditVerifyOptions): Promise<AuditVerification>
  /** Publishes a signed checkpoint of every chain's newest link to storage the table's writers cannot edit. */
  publishCheckpoints(sink: AuditAnchorSink): Promise<readonly AuditCheckpoint[]>
  /**
   * Turns protection on once: seals every record already in the table (they join the chain at the next `link`) and writes the signed
   * activation record. After it, a record without a seal is a finding. Run it when every writer has the sealer.
   */
  activate(options?: { readonly pageSize?: number }): Promise<{ readonly adopted: number; readonly at: number }>
  /** A signed export, as JSON lines. */
  export(): AsyncGenerator<string>
}

export function createDrizzleAuditChain(args: { readonly dialect: DrizzleAuditChainDialect; readonly table: Table; readonly markers: Table; readonly keyring: AuditKeyring; readonly exclusive?: AuditChainWriter["exclusive"] }): DrizzleAuditChain {
  const store: DrizzleAuditChainStore = createDrizzleAuditChainStore({ dialect: args.dialect, table: args.table, markers: args.markers, deleteExpiredWhere: async () => { throw new Error("the chain handle does not prune; use the audit retention") } })
  const { keyring } = args
  return Object.freeze({
    link: (options?: AuditChainerOptions) => chainAuditRecords(args.exclusive ? { ...store, exclusive: args.exclusive } : store, keyring, options),
    verify: (options?: AuditVerifyOptions) => verifyAuditChain(store, keyring, options),
    publishCheckpoints: (sink: AuditAnchorSink) => publishAuditCheckpoints(store, keyring, sink),
    activate: (options?: { readonly pageSize?: number }) => activateAuditChain(store, keyring, options ?? {}),
    export: () => exportAuditChain(store, keyring),
  })
}

/** A unique-key collision, a deadlock or a serialization failure: another chainer took the sequence numbers first. */
export function isChainConflict(error: unknown, dialect: "postgresql" | "mysql" | "d1"): boolean {
  const kind = classifyPersistenceFailure(error, dialect)
  return kind === "unique_violation" || kind === "deadlock" || kind === "serialization_failure"
}
