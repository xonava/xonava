import { primaryReadSource, type DatasourceCapabilities, type RepositoryReadSource } from "@xonava/core/persistence"

/**
 * D1 reads here always go to the one primary database (the adapter does not use D1 read replication), so reads prove `strong`,
 * `session`, `eventual` and `bounded-stale` (lag zero). D1 offers no interactive transaction, so `transaction` is never provable:
 * a read that declares it is refused, and so is a transaction-scoped read.
 */
export function d1ReadSource(): RepositoryReadSource {
  return primaryReadSource()
}

/** What D1 proves, for a `TrustedPersistenceRouter` binding. Writes commit through atomic batches, not interactive transactions. */
export function d1DatasourceCapabilities(): DatasourceCapabilities {
  return { readConsistency: ["strong", "session", "eventual", "bounded-stale"], topology: "primary", writable: true, localTransactions: true }
}
