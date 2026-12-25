import type { DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"
import type { BulkImportDefinition } from "./definition"

/** Why one row was not written. The code is stable; no value of the row is ever part of it. */
export interface BulkRowError {
  readonly row: number
  readonly code: string
  readonly column?: string
}

/** What a row will do, decided before it is written and kept, so that a retry sends the identical write. */
export type BulkRowPlan =
  | { readonly action: "create" }
  | { readonly action: "update"; readonly id: string; readonly version?: number }

export type BulkRowResult = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly column?: string }

export interface BulkRowInput {
  readonly row: number
  readonly values: Readonly<Record<string, unknown>>
}

/**
 * The only way an import reads or writes rows. An implementation must use the same validation, authorization, tenant scope,
 * encryption, audit, outbox and cache invalidation as the API (`@xonava/adapters/bulk` uses the generated CRUD handlers).
 */
export interface BulkRowTarget<TSession> {
  /** The requester's rights as they are now. Null when the requester may no longer import. */
  authorize(authority: DurableExecutionAuthorityV1, signal?: AbortSignal): Promise<TSession | null>
  plan(session: TSession, rules: BulkImportDefinition, row: BulkRowInput): Promise<BulkRowPlan | { readonly ok: false; readonly code: string; readonly column?: string }>
  /** Every decision of `write`, with nothing written. */
  check(session: TSession, plan: BulkRowPlan, row: BulkRowInput): Promise<BulkRowResult>
  /**
   * Writes one row exactly once per `idempotencyKey`: the receipt commits with the row. Throws when the outcome could not be
   * established and the row should be tried again.
   */
  write(session: TSession, plan: BulkRowPlan, row: BulkRowInput, idempotencyKey: string): Promise<BulkRowResult>
  /**
   * After the last write under a session, also when the import stops or fails there: the place for work that one batch shares,
   * such as one live signal for all its rows. The rows are committed, so it must not throw; if it does, the error is ignored.
   */
  endBatch?(session: TSession): Promise<void>
}

export interface BulkPage {
  readonly rows: readonly Readonly<Record<string, unknown>>[]
  readonly nextCursor: string | null
}

/** The only way an export reads rows: the list route, with the requester's filters, masking and field visibility. */
export interface BulkPageSource<TSession> {
  authorize(authority: DurableExecutionAuthorityV1, signal?: AbortSignal): Promise<TSession | null>
  page(session: TSession, query: string, cursor: string | null): Promise<BulkPage>
}
