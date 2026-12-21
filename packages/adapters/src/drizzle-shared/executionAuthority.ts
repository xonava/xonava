import { ConfigurationError } from "@xonava/core/domain"
import { decodeStoredExecutionAuthority, type DurableExecutionAuthorityV1 } from "@xonava/core/security"

/**
 * Reads an `authority` column. A null, undefined or empty column is a record without authority (null). A column that does not
 * decode (corrupt text, an unknown future format version) is NOT reported as missing: that would let the deprecated legacy
 * opt-in run a corrupt record as a system identity. It is returned as an invalid marker that fails validation in the worker,
 * which dead-letters or fails the record with AUTHORITY_INVALID.
 */
export function readStoredAuthority(raw: unknown): DurableExecutionAuthorityV1 | null {
  try {
    return decodeStoredExecutionAuthority(raw)
  } catch {
    return Object.freeze({ format: "framework.execution-authority", formatVersion: -1, corrupt: true }) as unknown as DurableExecutionAuthorityV1
  }
}

/** A store cannot persist authority through a column map or table that has no authority column; it never drops it silently. */
export function assertAuthorityColumn(hasColumn: boolean, store: string): void {
  if (!hasColumn) throw new ConfigurationError(`${store} has no 'authority' column, so execution authority cannot be persisted. Fix: apply the durable execution authority migration (0.4.3) and map the column`)
}

/**
 * `countWithoutAuthority` reads at most this many rows. Its only consumer is the dispatcher's authority-gap warning, which needs
 * to know that some work is waiting, not how much: a bounded probe costs the same however large the backlog or history grows.
 */
export const AUTHORITY_GAP_PROBE_LIMIT = 1000
