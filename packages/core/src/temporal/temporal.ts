import { guardIo } from "../operation/ioGuard"
import { TEMPORAL_HISTORY_IO } from "../operation/ioPorts"
import type { IoContext } from "../operation/deadline"
import { systemClock, type Clock } from "../kernel/clock"
import { ConfigurationError } from "../domain/errors"
import { assertEntityVersion } from "../serialization/version"
import { snapshotData } from "../kernel/snapshotData"
import type { TemporalHistoryStore, TemporalReconstruction, TemporalResource, TemporalRevision, TemporalSnapshot } from "./types"

const DEFAULT_MAX_REVISIONS = 10_000
const DEFAULT_PAGE_SIZE = 250

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
// RegExp#test coerces its argument (["a"] and 5 would match), so identities must be checked as strings first.
const isKey = (value: unknown): boolean => typeof value === "string" && KEY_PATTERN.test(value)
function validDate(value: unknown): value is Date { return value instanceof Date && !Number.isNaN(value.getTime()) }
function resource(value: TemporalResource): void { if (!value || typeof value.scopeId !== "string" || !value.scopeId || value.scopeId.length > 1024 || /[\0\r\n]/.test(value.scopeId) || !isKey(value.entityType) || !isKey(value.entityId)) throw new ConfigurationError("Temporal resource identity is invalid: scopeId must be a non-empty string of at most 1024 characters without NUL or line breaks, and entityType and entityId must be keys of at most 256 characters. Fix: pass a resource with a valid scopeId, entityType and entityId.") }
function revision(value: number, allowZero = false): void { if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) throw new ConfigurationError("Temporal revision must be a positive safe integer") }
function state(value: unknown): void { if (value !== null && (!value || typeof value !== "object" || Array.isArray(value))) throw new ConfigurationError("Temporal state must be a record or null") }

export function validateTemporalRevision<TState extends Readonly<Record<string, unknown>>>(value: TemporalRevision<TState>): TemporalRevision<TState> {
  resource(value); revision(value.revision); if (!validDate(value.occurredAt)) throw new ConfigurationError("Temporal revision timestamp is invalid: occurredAt must be a valid Date. Fix: set occurredAt to the Date the change happened.")
  if (!["created", "updated", "deleted", "restored"].includes(value.kind)) throw new ConfigurationError("Temporal revision kind is invalid: it must be created, updated, deleted or restored. Fix: set kind to one of those.")
  state(value.state)
  if (value.kind === "deleted" && value.state !== null) throw new ConfigurationError("Deleted temporal revision must have null state")
  if (value.kind !== "deleted" && value.state === null) throw new ConfigurationError("Non-deleted temporal revision must have state")
  if (value.entityVersion !== undefined) assertEntityVersion(value.entityVersion)
  for (const [name, id] of [["event", value.eventId], ["audit", value.auditId]] as const) if (id !== undefined && !isKey(id)) throw new ConfigurationError(`Temporal ${name} identity is invalid: it must be a key of at most 256 characters that starts with a letter or digit. Fix: pass a valid ${name} id, or omit it.`)
  return snapshotData(value, { label: "Temporal revision" })
}

export function validateTemporalSnapshot<TState extends Readonly<Record<string, unknown>>>(value: TemporalSnapshot<TState>): TemporalSnapshot<TState> {
  resource(value); revision(value.revision, true); if (!validDate(value.occurredAt)) throw new ConfigurationError("Temporal snapshot timestamp is invalid: occurredAt must be a valid Date. Fix: set occurredAt to the Date the snapshot was taken."); state(value.state)
  if (value.revision === 0 && value.state !== null) throw new ConfigurationError("A revision-0 temporal snapshot cannot carry state, because revision 0 is the state before creation. Fix: set state to null, or use a revision of 1 or more.")
  return snapshotData(value, { label: "Temporal snapshot" })
}

export async function reconstructAsOf<TState extends Readonly<Record<string, unknown>>>(store: TemporalHistoryStore<TState>, target: TemporalResource, asOf: Date, options: { maxRevisions?: number; pageSize?: number; io?: IoContext; clock?: Clock } = {}): Promise<TemporalReconstruction<TState>> {
  const guarded = guardIo(store, TEMPORAL_HISTORY_IO as never, { clock: options.clock ?? systemClock, ...(options.io !== undefined ? { io: options.io } : {}) })
  resource(target); if (!validDate(asOf)) throw new ConfigurationError("Temporal as-of timestamp is invalid: asOf must be a valid Date. Fix: pass a valid Date as the as-of time.")
  const max = options.maxRevisions ?? DEFAULT_MAX_REVISIONS, pageSize = options.pageSize ?? Math.min(DEFAULT_PAGE_SIZE, max)
  if (!Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > max) throw new ConfigurationError("Temporal replay limits are invalid: maxRevisions and pageSize must be positive safe integers with pageSize at most maxRevisions. Fix: pass limits in that range, or omit them for the defaults.")
  const base = await guarded.latestSnapshot(target, asOf)
  let currentRevision = 0, currentState: TState | null = null, replayed = 0, cursor = 0
  if (base) { const checked = validateTemporalSnapshot<TState>(base); if (checked.scopeId !== target.scopeId || checked.entityType !== target.entityType || checked.entityId !== target.entityId) throw new ConfigurationError("Temporal store returned a snapshot outside the request, so it is not applied to the requested resource. Fix: make latestSnapshot return only a snapshot of the requested scope, entity type and entity id."); if (checked.occurredAt > asOf) throw new ConfigurationError("Temporal store returned a future snapshot, which is after the requested as-of time and would leak later state. Fix: make latestSnapshot return only a snapshot at or before asOf."); currentRevision = checked.revision; cursor = checked.revision; currentState = checked.state }
  while (true) {
    const limit = Math.min(pageSize, max - replayed)
    const page = await guarded.revisions(target, { afterRevision: cursor, asOf, limit })
    if (!page || !Array.isArray(page.items) || typeof page.hasMore !== "boolean" || (page.hasMore && page.items.length === 0) || page.items.length > limit) throw new ConfigurationError("Temporal store returned an invalid revision page, so the replay cannot continue. Fix: make revisions return { items, hasMore } with at most limit items, and some item whenever hasMore is true.")
    for (const raw of page.items) {
      const item = validateTemporalRevision<TState>(raw)
      if (item.scopeId !== target.scopeId || item.entityType !== target.entityType || item.entityId !== target.entityId || item.occurredAt > asOf) throw new ConfigurationError("Temporal store returned a revision outside the request, so it is not replayed. Fix: make revisions return only revisions of the requested resource at or before asOf.")
      if (item.revision !== cursor + 1) throw new ConfigurationError("Temporal revision stream is not contiguous, so the state at the as-of time cannot be proven. Fix: make revisions return consecutive revision numbers after afterRevision, with no gaps or repeats.")
      if (cursor === 0 && item.kind !== "created") throw new ConfigurationError("Temporal revision stream must begin with creation")
      if (cursor > 0 && currentState === null && item.kind !== "restored") throw new ConfigurationError("Deleted temporal state must be restored before further updates")
      if (cursor > 0 && currentState !== null && item.kind !== "updated" && item.kind !== "deleted") throw new ConfigurationError("Active temporal state only accepts update or deletion, so the stream is inconsistent. Fix: repair the history so a revision after an active one is an update or a delete.")
      cursor = currentRevision = item.revision; currentState = item.state; replayed++
      if (replayed > max) throw new ConfigurationError("Temporal replay exceeds the configured revision limit, so the state is not reconstructed from a partial history. Fix: store a snapshot nearer the as-of time, or raise maxRevisions.")
    }
    if (!page.hasMore) break
    if (replayed >= max) throw new ConfigurationError("Temporal replay exceeds the configured revision limit, so the state is not reconstructed from a partial history. Fix: store a snapshot nearer the as-of time, or raise maxRevisions.")
  }
  return snapshotData({ resource: target, asOf, revision: currentRevision || null, state: currentState, deleted: currentRevision > 0 && currentState === null, replayedRevisions: replayed }, { label: "Temporal reconstruction" })
}
