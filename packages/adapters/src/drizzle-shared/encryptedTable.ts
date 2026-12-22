import { ConfigurationError } from "@xonava/core/domain"
import { encryptedFieldsOf, type EncryptionEntity } from "@xonava/core/encryption"

interface TableColumn { readonly name?: string; readonly dataType?: string; readonly isUnique?: boolean; readonly primary?: boolean }

/** The parts of a dialect's `getTableConfig` that make columns unique. */
export interface TableUniqueness {
  readonly indexes: ReadonlyArray<{ readonly config: { readonly unique?: boolean; readonly columns: readonly unknown[] } }>
  readonly uniqueConstraints: ReadonlyArray<{ readonly columns: readonly unknown[] }>
  readonly primaryKeys: ReadonlyArray<{ readonly columns: readonly unknown[] }>
}

/**
 * The table of an entity with encrypted fields, checked at registration: envelopes need a text column, and a unique
 * constraint can only be on a blind index declared unique (every envelope is different, so one on it would hold nothing).
 */
export function assertEncryptedTable(entity: EncryptionEntity, key: string, columnMap: Readonly<Record<string, unknown>>, uniqueness: () => TableUniqueness): void {
  const bindings = encryptedFieldsOf(entity)
  if (bindings.size === 0) return
  const table = uniqueness()
  const groups = [...table.indexes.filter((index) => index.config.unique).map((index) => index.config.columns), ...table.uniqueConstraints.map((constraint) => constraint.columns), ...table.primaryKeys.map((constraint) => constraint.columns)]
  const column = (field: string): TableColumn => columnMap[field] as TableColumn
  const isUnique = (field: string): boolean => column(field).isUnique === true || column(field).primary === true || groups.some((group) => group.some((member) => (member as TableColumn).name === column(field).name))
  for (const binding of bindings.values()) {
    for (const field of [binding.field, ...(binding.index ? [binding.index.field] : [])]) {
      if (column(field).dataType !== "string") throw new ConfigurationError(`Entity "${key}" field "${field}" must be a text column, because it holds an encrypted envelope or a blind index. Fix: change the column to text.`)
    }
    if (isUnique(binding.field)) throw new ConfigurationError(`Entity "${key}" has a unique constraint on the encrypted field "${binding.field}", which cannot hold: every stored value differs. Fix: declare a blindIndex with unique: true and put the constraint on its column.`)
    if (binding.index && !binding.index.unique && isUnique(binding.index.field)) throw new ConfigurationError(`Entity "${key}" has a unique constraint on the blind index "${binding.index.field}" that is not declared unique. Fix: set blindIndex.unique to true, which also stops an index key rotation from admitting duplicates.`)
  }
}
