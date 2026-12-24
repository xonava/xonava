import type { OutboxSealer } from "@xonava/core/events"
import { ConfigurationError, ConflictError, type DurableAuthorityProvenanceV1, type FencingToken } from "@xonava/core/domain"
import type { OutboxAdminPort, OutboxDeliveryPage, ListOutboxDeliveriesArgs } from "@xonava/core/events"
import { requeueOutboxDelivery, validateListDueDeliveries, validateOutboxList } from "@xonava/core/events"
import { pageFromRows } from "@xonava/core/domain"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import type { DeliveryPruneResult, ListDueDeliveriesArgs, InboxKey, InboxPort, InboxReplayRequest, InboxPruneRequest, InboxRecord, InboxRetentionPort, OutboxDeliveryKey, OutboxDeliveryRecord, OutboxPruneRequest, OutboxRetentionPort, OutboxStore } from "@xonava/core/events"
import {
  acknowledgeInboxRecord, appendOutboxDelivery, assertReplayAuthorization, claimInboxRecord, claimOutboxDelivery, deadLetterInboxRecord, markOutboxDeliveryPublished,
  observeInboxRecord, recordOutboxDeliveryFailure, releaseInboxClaim, releaseOutboxClaim, renewInboxClaim, replayInboxRecord, scheduleInboxRetry, validateInboxPrune, validateOutboxPrune,
} from "@xonava/core/events"

/** Which terminal records a prune deletes: one state and the ISO timestamp field it is judged by. */
export type DeliveryPruneSpec =
  | { readonly state: "published"; readonly timeField: "publishedAt"; readonly ttlMs: number; readonly limit: number }
  | { readonly state: "processed"; readonly timeField: "processedAt"; readonly ttlMs: number; readonly limit: number }

/** Validates a prune spec before a backend interpolates its field name into SQL. */
export function assertDeliveryPruneSpec(spec: DeliveryPruneSpec): void {
  const valid = (spec.state === "published" && spec.timeField === "publishedAt") || (spec.state === "processed" && spec.timeField === "processedAt")
  if (!valid || !Number.isSafeInteger(spec.ttlMs) || spec.ttlMs < 1 || !Number.isSafeInteger(spec.limit) || spec.limit < 1) throw new ConfigurationError("Invalid delivery prune spec: the state, time field, ttlMs and limit must name a published or processed delivery and positive integers. Fix: prune published deliveries by publishedAt or processed deliveries by processedAt, with an integer ttlMs and limit of at least 1.")
}

/** The cutoff a prune compares stored ISO timestamps against, from the backend's clock. Stored times are toISOString(). */
export function deliveryPruneCutoff(backendNow: Date, ttlMs: number): string {
  return new Date(backendNow.getTime() - ttlMs).toISOString()
}

/** A page of records for an operator listing: ascending `record_key`, strictly after `after`, at most `limit` rows. */
export interface DeliveryListSpec {
  readonly state?: string
  readonly scopeId?: string
  readonly after?: string
  readonly limit: number
}

export interface DeliveryDueSpec {
  /** The instant "due" is judged at, as the ISO string records store `nextAttemptAt` in. */
  readonly nowIso: string
  readonly limit: number
}

export interface AtomicRecordBackend<TKey, TRecord> {
  readonly transactional: boolean
  /** Lists stored records (never the placeholder of a row that was locked but not yet written) with their encoded keys. Optional: stores refuse to list without it. */
  list?(spec: DeliveryListSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]>
  /**
   * The `pending` and `retry_scheduled` records whose `nextAttemptAt` (absent counts as earliest) is at or before `spec.nowIso`,
   * ordered by that time and then by key, at most `spec.limit`, read through the due index. Optional: stores refuse to list due without it.
   */
  listDue?(spec: DeliveryDueSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]>
  /**
   * Deletes up to `spec.limit` records in `spec.state` whose `spec.timeField` is older than `spec.ttlMs` by the backend's
   * clock, re-checking the condition as it deletes. Returns the number deleted. Optional: stores refuse to prune without it.
   */
  prune?(spec: DeliveryPruneSpec): Promise<number>
  /** Optional, for a dry run: how many records `prune(spec)` would select now by its own predicate, at most `cap`; a read. */
  countPrunable?(spec: DeliveryPruneSpec, cap: number): Promise<number>
  transact<TResult>(key: TKey, transition: (current: TRecord | null, backendNow: Date, freshToken: () => string, transaction?: unknown) => { readonly record: TRecord; readonly result: TResult } | Promise<{ readonly record: TRecord; readonly result: TResult }>): Promise<TResult>
  read(key: TKey): Promise<TRecord | null>
  /** The record for each key, in key order (`null` where there is none), in one query. Optional: the store reads one key at a time without it. */
  readMany?(keys: readonly TKey[]): Promise<readonly (TRecord | null)[]>
}

async function listDueWith<TRecord>(backend: { listDue?(spec: DeliveryDueSpec): Promise<readonly { readonly key: string; readonly record: TRecord }[]> }, args: ListDueDeliveriesArgs) {
  if (typeof backend.listDue !== "function") throw new ConfigurationError("This delivery record backend cannot list due records, because it implements no listDue operation. Fix: use a delivery record backend that implements listDue, or do not call listDue on this store.")
  return backend.listDue(validateListDueDeliveries(args))
}

async function pruneWith(backend: { prune?(spec: DeliveryPruneSpec): Promise<number> }, spec: DeliveryPruneSpec): Promise<DeliveryPruneResult> {
  if (typeof backend.prune !== "function") throw new ConfigurationError("This delivery record backend cannot prune, because it implements no prune operation. Fix: use a delivery record backend that implements prune, or do not call prune on this store.")
  return { deleted: await backend.prune(spec) }
}

function existing<T>(current: T | null, message?: string): T {
  if (!current) throw new ConflictError(message)
  return current
}

/**
 * Persistence for the core delivery state machines. Every rule lives in
 * core/events (pure transitions); this class only runs each transition
 * atomically against the current record through the backend.
 */
export class FencedInboxStore implements InboxPort, InboxRetentionPort {
  constructor(private readonly backend: AtomicRecordBackend<InboxKey, InboxRecord>) {}
  /** Deletes processed records older than `processedTtlMs`; see InboxPruneRequest. */
  async prune(request: InboxPruneRequest): Promise<DeliveryPruneResult> {
    const { ttlMs, limit } = validateInboxPrune(request)
    return pruneWith(this.backend, { state: "processed", timeField: "processedAt", ttlMs, limit })
  }
  /** The due `pending` and `retry_scheduled` records, oldest due first; see InboxPort.listDue. */
  async listDue(args: ListDueDeliveriesArgs): Promise<readonly InboxRecord[]> {
    return (await listDueWith(this.backend, args)).map((row) => row.record)
  }
  observe(record: InboxRecord): Promise<InboxRecord> {
    return this.backend.transact({ consumerKey: record.consumerKey, messageId: record.messageId, scopeId: record.scopeId }, (current, now) => { const next = observeInboxRecord(current, record, now); return { record: next, result: next } })
  }
  get(key: InboxKey): Promise<InboxRecord | null> { return this.backend.read(key) }
  claim(key: InboxKey, owner: string, leaseMs: number, maxAttempts?: number): Promise<InboxRecord | null> {
    return this.backend.transact<InboxRecord | null>(key, (current, now, freshToken) => {
      const record = existing(current, "Inbox record not observed")
      const next = claimInboxRecord(record, { owner, token: freshToken(), leaseMs, now, ...(maxAttempts !== undefined ? { maxAttempts } : {}) })
      return { record: next ?? record, result: next }
    })
  }
  renew(key: InboxKey, fence: FencingToken, leaseMs: number): Promise<InboxRecord> {
    return this.backend.transact(key, (current, now) => { const next = renewInboxClaim(existing(current), { fence, leaseMs, now }); return { record: next, result: next } })
  }
  acknowledge<T>(key: InboxKey, fence: FencingToken, localMutation: (transaction?: unknown) => Promise<T>): Promise<{ record: InboxRecord; result: T }> {
    if (!this.backend.transactional) throw new ConfigurationError("Transactional inbox acknowledgement is unsupported by this backend, because it cannot run the local mutation and the acknowledgement in one transaction. Fix: acknowledge on a transactional inbox store (the PostgreSQL or MySQL one), not on this backend.")
    return this.backend.transact(key, async (current, now, _freshToken, transaction) => {
      const record = existing(current)
      // Fence before running the mutation, then transition in the same transaction.
      const next = acknowledgeInboxRecord(record, fence, now)
      const result = await localMutation(transaction)
      return { record: next, result: { record: next, result } }
    })
  }
  scheduleRetry(key: InboxKey, fence: FencingToken, failureCode: string, delayMs: number, maxAttempts: number): Promise<InboxRecord> {
    return this.backend.transact<InboxRecord>(key, (current, now) => { const next = scheduleInboxRetry(existing(current), { fence, code: failureCode, delayMs, maxAttempts, now }); return { record: next, result: next } })
  }
  /** Hands the claim back at shutdown without spending the attempt; see releaseInboxClaim. */
  release(key: InboxKey, fence: FencingToken): Promise<InboxRecord> {
    return this.backend.transact(key, (current, now) => { const next = releaseInboxClaim(existing(current), fence, now); return { record: next, result: next } })
  }
  deadLetter(key: InboxKey, fence: FencingToken, failureCode: string): Promise<InboxRecord> {
    return this.backend.transact(key, (current, now) => { const next = deadLetterInboxRecord(existing(current), { fence, code: failureCode, now }); return { record: next, result: next } })
  }
  replay(key: InboxKey, request: InboxReplayRequest): Promise<InboxRecord> {
    assertReplayAuthorization(request, key)
    request.validateReplayEligibility()
    return this.backend.transact<InboxRecord>(key, (current, now) => {
      const next = replayInboxRecord(existing(current, "Only dead-lettered delivery may be replayed"), { requestedBy: request.requestedBy, reason: request.reason, now, ...(request.authority !== undefined ? { authority: request.authority } : {}) })
      return { record: next, result: next }
    })
  }
}

export class FencedOutboxStore implements OutboxStore, OutboxRetentionPort, OutboxAdminPort {
  constructor(private readonly backend: AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>) {}
  /** Deletes published delivery records older than `publishedTtlMs`; see OutboxPruneRequest. */
  async prune(request: OutboxPruneRequest): Promise<DeliveryPruneResult> {
    const { ttlMs, limit } = validateOutboxPrune(request)
    return pruneWith(this.backend, { state: "published", timeField: "publishedAt", ttlMs, limit })
  }
  /** Dry run: how many published records `prune` would select now, at most `cap`, by the backend's own prune predicate. */
  async countPrunable(request: OutboxPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { ttlMs, limit } = validateOutboxPrune(request)
    if (typeof this.backend.countPrunable !== "function") throw new ConfigurationError("This delivery record backend cannot count what a prune would delete, because it implements no countPrunable operation. Fix: use a delivery record backend that implements countPrunable, or run the prune without --dry-run.")
    return pruneCountOf(await this.backend.countPrunable({ state: "published", timeField: "publishedAt", ttlMs, limit }, request.cap), request.cap)
  }
  /** Ascending store key inside the optional state and scope filters; see OutboxAdminPort. */
  async list(args: ListOutboxDeliveriesArgs): Promise<OutboxDeliveryPage> {
    const page = validateOutboxList(args)
    if (typeof this.backend.list !== "function") throw new ConfigurationError("This delivery record backend cannot list, because it implements no list operation. Fix: use a delivery record backend that implements list, or do not call list on this store.")
    const rows = await this.backend.list({ ...(page.state === undefined ? {} : { state: page.state }), ...(page.scopeId === undefined ? {} : { scopeId: page.scopeId }), ...(page.cursor === undefined ? {} : { after: page.cursor }), limit: page.limit + 1 })
    const { items, nextCursor } = pageFromRows(rows, page.limit, (row) => row.key)
    return { records: items.map((row) => row.record), nextCursor }
  }
  /** The due `pending` and `retry_scheduled` deliveries, oldest due first; see OutboxStore.listDue. */
  async listDue(args: ListDueDeliveriesArgs): Promise<readonly OutboxDeliveryRecord[]> {
    return (await listDueWith(this.backend, args)).map((row) => row.record)
  }
  /**
   * Seals the envelopes stored before sealing was activated, so they stay publishable (see `activateOutboxSealing`). One atomic
   * step per delivery; published ones are left alone.
   */
  async adoptSeals(sealer: OutboxSealer, pageSize: number): Promise<number> {
    let adopted = 0
    for (const state of ["pending", "claimed", "retry_scheduled", "dead_lettered"] as const) {
      let cursor: string | undefined
      do {
        const page = await this.list({ state, limit: pageSize, ...(cursor === undefined ? {} : { cursor }) })
        for (const listed of page.records) {
          const envelope = listed.envelope
          if (envelope.seal !== undefined) continue
          const seal = await sealer.sealFacts({ messageId: envelope.messageId, eventType: envelope.eventType, payloadVersion: envelope.payloadVersion, scopeId: envelope.scopeId, occurredAt: envelope.occurredAt, provenance: envelope.provenance, payload: envelope.payload })
          adopted += await this.backend.transact<number>({ messageId: envelope.messageId, scopeId: listed.scopeId }, (current) => {
            const record = existing(current)
            if (record.envelope.seal !== undefined) return { record, result: 0 }
            return { record: { ...record, envelope: { ...record.envelope, seal } }, result: 1 }
          })
        }
        cursor = page.nextCursor ?? undefined
      } while (cursor !== undefined)
    }
    return adopted
  }
  /** Moves a dead-lettered delivery back to pending in one atomic transition against the current record. */
  requeue(key: OutboxDeliveryKey): Promise<OutboxDeliveryRecord> {
    return this.backend.transact(key, (current) => { const next = requeueOutboxDelivery(existing(current, "Outbox delivery not found")); return { record: next, result: next } })
  }
  append(record: OutboxDeliveryRecord): Promise<OutboxDeliveryRecord> {
    return this.backend.transact({ messageId: record.envelope.messageId, scopeId: record.scopeId }, (current) => { const next = appendOutboxDelivery(current, record); return { record: next, result: next } })
  }
  get(key: OutboxDeliveryKey) { return this.backend.read(key) }
  /** One backend read for the whole batch when the backend has `readMany`, else one read per key; see OutboxStore.getMany. */
  async getMany(keys: readonly OutboxDeliveryKey[]): Promise<readonly (OutboxDeliveryRecord | null)[]> {
    if (keys.length === 0) return []
    return this.backend.readMany ? this.backend.readMany(keys) : Promise.all(keys.map((key) => this.backend.read(key)))
  }
  claim(key: OutboxDeliveryKey, owner: string, leaseMs: number, maxAttempts?: number): Promise<OutboxDeliveryRecord | null> {
    return this.backend.transact<OutboxDeliveryRecord | null>(key, (current, now, freshToken) => {
      const record = existing(current)
      const next = claimOutboxDelivery(record, { owner, token: freshToken(), leaseMs, now, ...(maxAttempts !== undefined ? { maxAttempts } : {}) })
      return { record: next ?? record, result: next }
    })
  }
  markPublished(key: OutboxDeliveryKey, fence: FencingToken): Promise<OutboxDeliveryRecord> {
    return this.backend.transact(key, (current, now) => { const next = markOutboxDeliveryPublished(existing(current), fence, now); return { record: next, result: next } })
  }
  /** Hands the claim back at shutdown without spending the attempt; see releaseOutboxClaim. */
  release(key: OutboxDeliveryKey, fence: FencingToken): Promise<OutboxDeliveryRecord> {
    return this.backend.transact(key, (current, now) => { const next = releaseOutboxClaim(existing(current), fence, now); return { record: next, result: next } })
  }
  recordFailure(key: OutboxDeliveryKey, fence: FencingToken, code: string, delayMs: number, maxAttempts: number): Promise<OutboxDeliveryRecord> {
    return this.backend.transact(key, (current, now) => { const next = recordOutboxDeliveryFailure(existing(current), { fence, code, delayMs, maxAttempts, now }); return { record: next, result: next } })
  }
}
