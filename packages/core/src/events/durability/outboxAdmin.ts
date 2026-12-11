import { ConfigurationError } from "../../domain/errors"
import { validateAdminPage, type AdminPageRequest } from "../../domain/adminPaging"
import type { ExecutionScopeId } from "../../domain/executionScope"
import type { IoContext } from "../../operation/deadline"
import type { OutboxDeliveryKey, OutboxDeliveryRecord, OutboxDeliveryState } from "./outboxStore"

export const OUTBOX_DELIVERY_STATES: readonly OutboxDeliveryState[] = Object.freeze(["pending", "claimed", "published", "retry_scheduled", "dead_lettered"])

export interface ListOutboxDeliveriesArgs {
  readonly state?: OutboxDeliveryState
  /** Only deliveries of this execution scope (`fscope:v1:...`). */
  readonly scopeId?: ExecutionScopeId
  /** Page size; defaults to `DEFAULT_ADMIN_PAGE_LIMIT`, at most `MAX_ADMIN_PAGE_LIMIT`. */
  readonly limit?: number
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string
}

/** Ascending store key (message id within scope). `nextCursor` is null on the last page. */
export interface OutboxDeliveryPage {
  readonly records: readonly OutboxDeliveryRecord[]
  readonly nextCursor: string | null
}

/**
 * What an operator tool needs from an outbox delivery store beyond `OutboxStore`.
 *
 * `requeue` sends a dead-lettered delivery back to `pending` (`requeueOutboxDelivery`) in one atomic transition against the current
 * record, so it can never race a claim: a record in any other state fails with a `ConflictError` and an unknown one with a
 * `ConflictError` too. The delivery runner then claims it as it claims any pending delivery.
 */
export interface OutboxAdminPort {
  list(args: ListOutboxDeliveriesArgs, io?: IoContext): Promise<OutboxDeliveryPage>
  requeue(key: OutboxDeliveryKey, io?: IoContext): Promise<OutboxDeliveryRecord>
}

export interface ValidatedOutboxList extends AdminPageRequest {
  readonly state?: OutboxDeliveryState
  readonly scopeId?: ExecutionScopeId
}

export function validateOutboxList(args: ListOutboxDeliveriesArgs): ValidatedOutboxList {
  const page = validateAdminPage(args)
  if (args.state !== undefined && !OUTBOX_DELIVERY_STATES.includes(args.state)) throw new ConfigurationError(`Outbox delivery state must be one of ${OUTBOX_DELIVERY_STATES.join(", ")}`)
  if (args.scopeId !== undefined && (typeof args.scopeId !== "string" || args.scopeId.length === 0)) throw new ConfigurationError("Outbox scope filter must be a non-empty scope id")
  return Object.freeze({ ...page, ...(args.state === undefined ? {} : { state: args.state }), ...(args.scopeId === undefined ? {} : { scopeId: args.scopeId }) })
}
