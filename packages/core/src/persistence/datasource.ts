import type { ExecutionScope } from "../domain/executionScope.js"
import type { ReadConsistencyClass } from "../query/readConsistency.js"

export type DatasourceKey = string & { readonly __brand?: "DatasourceKey" }
export type DataSourceAccess = "read" | "write"
/** `primary` takes writes and proves `strong` and `transaction`; `replica` trails a primary and proves at most `eventual` and `bounded-stale`. */
export type DatasourceTopology = "primary" | "replica"
export interface DatasourceCapabilities {
  /** The classes this source proves, exactly as listed: no class implies another. `bounded-stale` on a replica also needs a lag port. */
  readonly readConsistency: readonly ReadConsistencyClass[]
  /** Defaults to `primary` when `writable`, else `replica`. A writable replica is a configuration error. */
  readonly topology?: DatasourceTopology
  readonly writable: boolean
  readonly localTransactions: boolean
  readonly strongMultiSourceSnapshot?: boolean
}
export interface DatasourceRoutingRequest {
  readonly scope: ExecutionScope
  readonly source: DatasourceKey
  readonly access: DataSourceAccess
  readonly consistency: ReadConsistencyClass
}
