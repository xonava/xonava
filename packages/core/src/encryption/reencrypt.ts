import { ConfigurationError, PersistenceError } from "../domain/errors"
import { Predicate, type PredicateNode } from "../domain/predicate"
import type { EntityDescriptor, PersistenceProvider, UnversionedEntityDescriptor } from "../persistence/provider"
import { encryptedFieldsOf, hasEncryptedFields, storageViewOf } from "./declaration"
import { BLIND_INDEX_PREFIX, FIELD_ENVELOPE_PREFIX, type FieldEncryptionSession } from "./fieldEncryption"
import { openRow, sealValues } from "./repository"

const DEFAULT_PAGE_SIZE = 100

export interface ReencryptRequest<T = object> {
  /** The adapter's provider, built with `fieldEncryption`. */
  readonly persistence: PersistenceProvider
  readonly entity: EntityDescriptor<T>
  /** The tenant whose rows this pass rewrites. Required for a tenant entity. */
  readonly tenantId?: string
  /** `next` of the previous batch. */
  readonly after?: string
  /** Rows read by this call: default 100, at most the provider's page size. */
  readonly limit?: number
}

export interface ReencryptResult {
  readonly scanned: number
  /** Rows rewritten under the current keys, plaintext rows of a migration among them. */
  readonly rewritten: number
  /** Rows another writer changed while this batch read them. They were left alone; a later pass checks them again. */
  readonly conflicts: number
  /** Ids of rows a value of which cannot be opened. They were left as they are. */
  readonly unreadable: readonly string[]
  /** Pass as `after` to continue, or `null` when the pass is over. */
  readonly next: string | null
}

/** A blind index that is missing or malformed is not current: unlike a value, it is computed again. */
async function indexIsCurrent(session: FieldEncryptionSession, tenantId: string | null, index: unknown): Promise<boolean> {
  if (typeof index !== "string" || !index.startsWith(BLIND_INDEX_PREFIX)) return false
  try {
    return await session.isCurrent(tenantId, index)
  } catch (error) {
    if (error instanceof PersistenceError) return false
    throw error
  }
}

/**
 * One bounded batch of the re-encryption job: moves values written under older keys (and, for a field that accepts
 * plaintext, unencrypted values) to the current keys. Each row is written only if it still holds what was read, so a
 * concurrent update is never lost, and a row's version does not change. A rotation or migration is finished when a whole
 * pass reports nothing rewritten, no conflicts and nothing unreadable.
 */
export async function reencryptFields<T>(request: ReencryptRequest<T>): Promise<ReencryptResult> {
  const { persistence, tenantId, after } = request
  // The job reads and writes rows by field name only.
  const entity = request.entity as unknown as EntityDescriptor<Record<string, unknown>>
  const encryption = persistence.capabilities.fieldEncryption
  if (encryption === undefined || !hasEncryptedFields(entity)) throw new ConfigurationError(`Re-encryption of "${entity.name}" needs encrypted fields and a provider built with fieldEncryption. Fix: declare encrypted on a field and pass fieldEncryption to the provider.`)
  if (entity.tenantField !== undefined && tenantId === undefined) throw new ConfigurationError(`Re-encryption of "${entity.name}" rewrites one tenant at a time. Fix: pass the tenantId of one tenant.`)
  if (entity.tenantField === undefined && tenantId !== undefined) throw new ConfigurationError(`Re-encryption of "${entity.name}" covers an entity without a tenant field. Fix: remove tenantId.`)
  const pageSize = Math.min(persistence.capabilities.maxPageSize ?? DEFAULT_PAGE_SIZE, 1000)
  const limit = request.limit ?? Math.min(100, pageSize)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > pageSize) throw new ConfigurationError(`The re-encryption limit must be an integer from 1 to ${pageSize}.`)

  const primaryKey = entity.primaryKey ?? "id"
  const view = storageViewOf(entity) as unknown as UnversionedEntityDescriptor<Record<string, unknown>>
  const repository = persistence.repository<Record<string, unknown>, string>(view)
  if (typeof repository.updateOneWhere !== "function") throw new ConfigurationError("Re-encryption needs a repository with updateOneWhere. Fix: use a provider that has it.")
  const tenantFilter = entity.tenantField ? [Predicate.eq(entity.tenantField, tenantId!)] : []
  const filters: PredicateNode[] = [...tenantFilter, ...(after === undefined ? [] : [Predicate.gt(primaryKey, after)])]
  const page = await repository.findMany({
    ...(filters.length ? { filter: Predicate.and(...filters) } : {}),
    sort: [{ field: primaryKey, direction: "asc" }],
    pagination: { kind: "offset", page: 1, pageSize: limit },
  })

  const session = encryption.session({ refresh: true })
  const tenant = tenantId === undefined ? null : entity.fields[entity.tenantField!]?.type === "uuid" ? tenantId.toLowerCase() : tenantId
  let rewritten = 0, conflicts = 0
  const unreadable: string[] = []
  for (const row of page.rows) {
    const stale: string[] = []
    let data: Record<string, unknown>
    try {
      for (const binding of encryptedFieldsOf(entity).values()) {
        const value = row[binding.field]
        if (value === null || value === undefined) continue
        const sealedValue = typeof value === "string" && value.startsWith(FIELD_ENVELOPE_PREFIX)
        const index = binding.index ? row[binding.index.field] : undefined
        if (!sealedValue || !await session.isCurrent(tenant, value) || (binding.index && !await indexIsCurrent(session, tenant, index))) stale.push(binding.field)
      }
      if (stale.length === 0) continue
      const opened = await openRow(entity, row, session)
      const values = Object.fromEntries(stale.map((field) => [field, opened[field]]))
      const recordId = entity.fields[primaryKey]?.type === "uuid" ? String(row[primaryKey]).toLowerCase() : String(row[primaryKey])
      data = await sealValues(entity, values, { tenantId: tenant, recordId }, session)
    } catch (error) {
      // An outage stops the batch, to be run again; a value that cannot be opened is reported and the pass goes on.
      if (!(error instanceof PersistenceError)) throw error
      unreadable.push(String(row[primaryKey]))
      continue
    }
    const unchanged = stale.map((field) => Predicate.eq(field, row[field] as string))
    const { updatedCount } = await repository.updateOneWhere(Predicate.and(Predicate.eq(primaryKey, row[primaryKey] as string), ...tenantFilter, ...unchanged), data)
    if (updatedCount === 1) rewritten++
    else conflicts++
  }
  return { scanned: page.rows.length, rewritten, conflicts, unreadable, next: page.rows.length < limit ? null : String(page.rows.at(-1)![primaryKey]) }
}
