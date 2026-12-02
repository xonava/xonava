import { createFencingToken, fencingResource, type FencingToken } from "../../../domain/fencing"
import type { InboxRecord } from "../inbox"
import type { OutboxDeliveryRecord } from "../outboxStore"

/** The fence a delivery claim carries: this record's resource, the claim's owner (or `owner`) and `token`. */
export const outboxFence = (record: Pick<OutboxDeliveryRecord, "scopeId" | "envelope" | "claim">, token: string, owner?: string): FencingToken =>
  createFencingToken(fencingResource("outbox", record.scopeId, record.envelope.messageId), owner ?? record.claim?.owner ?? "o", token)
export const inboxFence = (record: Pick<InboxRecord, "scopeId" | "consumerKey" | "messageId" | "claim">, token: string, owner?: string): FencingToken =>
  createFencingToken(fencingResource("inbox", record.scopeId, record.consumerKey, record.messageId), owner ?? record.claim?.owner ?? "o", token)
