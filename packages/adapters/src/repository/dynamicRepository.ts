import { ConfigurationError } from "@xonava/core/domain"
import { hasDurableFields, withDurableCodecs } from "@xonava/core/persistence"
import { hasEncryptedFields } from "@xonava/core/encryption"
import type { DeleteOptions, EntityDescriptor, InsertRepository, PersistenceProvider, ReadOnlyPersistenceProvider, ReadOnlyRepository, ReadRepository, UnversionedEntityDescriptor, UpdateWhereOptions, VersionedEntityDescriptor } from "@xonava/core/persistence"
import type { PredicateNode } from "@xonava/core/domain"

/** Adapter-internal boundary for compiled descriptors whose version kind is known only at runtime. */
export interface InternalDynamicRepository<T, TId = string> extends ReadRepository<T, TId>, InsertRepository<T> {
  update(id: TId, data: Partial<T>, options?: UpdateWhereOptions): Promise<T>
  updateOneWhere?(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions): Promise<{ updatedCount: number }>
  updateOneWhereReturning?(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions): Promise<T | null>
  updateManyWhere?(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions): Promise<number>
  delete(id: TId, options?: DeleteOptions): Promise<void>
  deleteWhere?(filter: PredicateNode, options?: DeleteOptions): Promise<{ deletedCount: number }>
}

export function internalRepositoryForDescriptor<T, TId = string>(
  provider: PersistenceProvider,
  entity: EntityDescriptor<T>,
): InternalDynamicRepository<T, TId>
export function internalRepositoryForDescriptor<T, TId = string>(
  provider: ReadOnlyPersistenceProvider,
  entity: EntityDescriptor<T>,
): ReadOnlyRepository<T, TId>
export function internalRepositoryForDescriptor<T, TId = string>(
  provider: PersistenceProvider | ReadOnlyPersistenceProvider,
  entity: EntityDescriptor<T>,
): InternalDynamicRepository<T, TId> | ReadOnlyRepository<T, TId> {
  const repository = entity.versionField
    ? provider.repository<T, TId>(entity as VersionedEntityDescriptor<T>) as InternalDynamicRepository<T, TId> | ReadOnlyRepository<T, TId>
    : provider.repository<T, TId>(entity as UnversionedEntityDescriptor<T>) as InternalDynamicRepository<T, TId> | ReadOnlyRepository<T, TId>
  if (hasEncryptedFields(entity) && provider.capabilities.fieldEncryption === undefined) throw new ConfigurationError(`Entity "${entity.name}" has encrypted fields, which this persistence provider does not encrypt, so values would be stored as plaintext. Fix: use a Drizzle provider built with fieldEncryption.`)
  if (!hasDurableFields(entity)) return repository
  // The handlers speak the wire form, which is the encoded form: this is the wire view of the provider's domain repository. A
  // provider that does not apply the codecs would store the decoded value unconverted, so it is refused before any I/O.
  if (provider.capabilities.durableCodecs !== true) throw new ConfigurationError(`Entity "${entity.name}" has durable-codec fields, which this persistence provider does not apply, so stored values would not be converted. Fix: use a provider that applies durable codecs (the Drizzle providers declare it), or remove the codec fields from the entity.`)
  return withDurableCodecs(repository, entity, "wire")
}
