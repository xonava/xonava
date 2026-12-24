import { ConfigurationError, ConflictError, NotFoundError, OptimisticConcurrencyError, PersistenceError, ValidationError } from "../domain/errors"
import { Predicate, type PredicateNode, type PredicatePrimitive } from "../domain/predicate"
import type { AtomicBatchCommand, AtomicBatchEntityRef } from "../persistence/atomicBatchCommands"
import type { UpdateWhereOptions } from "../persistence/provider"
import type { QueryOptions } from "../query/queryPlan"
import { canonicalJsonString } from "../serialization/canonicalJson"
import { assertEncryptedCondition, blindIndexFields, encryptedFieldsOf, hasEncryptedFields, type EncryptedFieldBinding, type EncryptionEntity } from "./declaration"
import { FIELD_ENVELOPE_PREFIX, type FieldEncryption, type FieldEncryptionSession } from "./fieldEncryption"

type Row = Record<string, unknown>

const entityKey = (entity: EncryptionEntity): string => entity.namespace ? `${entity.namespace}:${entity.name}` : entity.name
const primaryKeyOf = (entity: EncryptionEntity): string => entity.primaryKey ?? "id"

/** A uuid compares without case, and a database may return it in another case than it was given. */
function canonicalId(entity: EncryptionEntity, field: string, value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") throw new PersistenceError(`Entity "${entity.name}" row has no ${field}, so its encrypted values cannot be bound to it`)
  return entity.fields[field]?.type === "uuid" ? String(value).toLowerCase() : String(value)
}

function tenantOf(entity: EncryptionEntity, value: unknown): string | null {
  return entity.tenantField === undefined ? null : canonicalId(entity, entity.tenantField, value)
}

interface Identity { readonly tenantId: string | null; readonly recordId: string }

const identityOf = (entity: EncryptionEntity, row: Row): Identity => ({
  tenantId: tenantOf(entity, entity.tenantField === undefined ? undefined : row[entity.tenantField]),
  recordId: canonicalId(entity, primaryKeyOf(entity), row[primaryKeyOf(entity)]),
})

const present = (value: unknown): boolean => value !== null && value !== undefined
/** Whether the write names an encrypted field or a blind index at all. */
const touches = (entity: EncryptionEntity, data: Row): boolean => [...encryptedFieldsOf(entity).keys(), ...blindIndexFields(entity)].some((field) => data[field] !== undefined)
/** Whether it writes a value that has to be encrypted, which needs the record's identity. */
const writesSecret = (entity: EncryptionEntity, data: Row): boolean => [...encryptedFieldsOf(entity).keys()].some((field) => present(data[field]))

function plaintextOf(entity: EncryptionEntity, binding: EncryptedFieldBinding, value: unknown): string {
  if (!binding.custom && typeof value !== "string") throw new ValidationError(`Field "${binding.field}" of ${entity.name} is an encrypted string, so it accepts only a string`)
  return canonicalJsonString(value)
}

/** The write as the table stores it: each encrypted value sealed, its blind index beside it. */
export async function sealValues(entity: EncryptionEntity, data: Row, identity: Identity | undefined, session: FieldEncryptionSession): Promise<Row> {
  for (const index of blindIndexFields(entity)) if (data[index] !== undefined) throw new ValidationError(`Field "${index}" of ${entity.name} is a blind index, which the framework alone writes. Fix: remove it from the values.`)
  const sealed: Row = { ...data }
  await Promise.all([...encryptedFieldsOf(entity).values()].map(async (binding) => {
    const value = data[binding.field]
    if (value === undefined) return
    if (value === null) {
      if (binding.index) sealed[binding.index.field] = null
      return
    }
    const plaintext = plaintextOf(entity, binding, value)
    const name = entityKey(entity)
    sealed[binding.field] = await session.encrypt({ entity: name, field: binding.field, ...identity! }, plaintext)
    if (binding.index) sealed[binding.index.field] = await session.blindIndex({ entity: name, field: binding.field, tenantId: identity!.tenantId }, plaintext, { unique: binding.index.unique })
  }))
  return sealed
}

/** The stored row as callers see it: values opened, blind indexes removed. A value that cannot be opened fails the read. */
export async function openRow(entity: EncryptionEntity, row: Row, session: FieldEncryptionSession): Promise<Row> {
  const opened: Row = { ...row }
  for (const index of blindIndexFields(entity)) delete opened[index]
  await Promise.all([...encryptedFieldsOf(entity).values()].map(async (binding) => {
    const value = row[binding.field]
    if (!present(value)) return
    if (typeof value === "string" && value.startsWith(FIELD_ENVELOPE_PREFIX)) {
      opened[binding.field] = JSON.parse(await session.decrypt({ entity: entityKey(entity), field: binding.field, ...identityOf(entity, row) }, value))
      return
    }
    if (!binding.acceptPlaintext) throw new PersistenceError(`Field "${binding.field}" of ${entity.name} is encrypted but the stored value is not an envelope. Fix: find how it was written; for existing data, declare acceptPlaintext and run the re-encryption job.`)
  }))
  return opened
}

/** An update that moves a record to another tenant or id would leave its values bound to the old one, unreadable. */
function assertBindingKept(entity: EncryptionEntity, data: Row, current: (field: string) => unknown): void {
  for (const field of [primaryKeyOf(entity), entity.tenantField]) {
    if (field === undefined || data[field] === undefined) continue
    const kept = current(field)
    if (!present(kept) || !present(data[field]) || canonicalId(entity, field, data[field]) !== canonicalId(entity, field, kept)) throw new ValidationError(`Field "${field}" of ${entity.name} cannot be changed by an update: its encrypted values are bound to it. Fix: insert the record anew with its values, then delete this one.`)
  }
}

/** The value `field` must equal for a row to match: a top-level equality, or one along nested ANDs. */
export function pinnedValue(filter: PredicateNode | undefined, field: string): PredicatePrimitive | undefined {
  if (filter === undefined) return undefined
  if (filter.kind === "condition") return filter.op === "eq" && filter.field === field && present(filter.value) ? filter.value as PredicatePrimitive : undefined
  if (filter.kind !== "and") return undefined
  for (const child of filter.filters) {
    const value = pinnedValue(child, field)
    if (value !== undefined) return value
  }
  return undefined
}

/** The predicate the database can answer: a comparison on an encrypted field becomes one on its blind index. */
export async function sealFilter(entity: EncryptionEntity, filter: PredicateNode, session: FieldEncryptionSession, tenantHint?: string): Promise<PredicateNode> {
  const pinned = entity.tenantField === undefined ? undefined : pinnedValue(filter, entity.tenantField) ?? tenantHint
  const visit = async (node: PredicateNode): Promise<PredicateNode> => {
    switch (node.kind) {
      case "literal": return node
      case "not": return Predicate.not(await visit(node.filter))
      case "and":
      case "or": return { kind: node.kind, filters: await Promise.all(node.filters.map(visit)) }
      case "condition": {
        assertEncryptedCondition(entity, node.field, node.op)
        const binding = encryptedFieldsOf(entity).get(node.field)
        if (binding === undefined || node.op === "isNull" || node.op === "isNotNull" || node.value === null) return node
        if (entity.tenantField !== undefined && pinned === undefined) throw new ConfigurationError(`A comparison on the encrypted field "${node.field}" of ${entity.name} needs the tenant it searches, because each tenant has its own index key. Fix: query through a tenant-scoped provider, or add an equality on "${entity.tenantField}".`)
        const context = { entity: entityKey(entity), field: node.field, tenantId: tenantOf(entity, pinned) }
        const literals = (node.op === "in" ? node.value as PredicatePrimitive[] : [node.value as PredicatePrimitive]).filter(present)
        const macs = (await Promise.all(literals.map((literal) => session.blindIndexCandidates(context, plaintextOf(entity, binding, literal))))).flat()
        const index = binding.index!.field
        const compare = node.op === "neq"
          ? (macs.length === 1 ? Predicate.neq(index, macs[0]!) : Predicate.and(...macs.map((value) => Predicate.neq(index, value))))
          : node.op === "eq" && macs.length === 1 ? Predicate.eq(index, macs[0]!) : Predicate.in(index, macs)
        if (!binding.acceptPlaintext) return compare
        // Rows the migration has not reached have no index yet: they are compared as the plaintext they still are.
        const raw = literals.filter((literal) => typeof literal === "string" && !literal.startsWith(FIELD_ENVELOPE_PREFIX))
        if (raw.length === 0) return compare
        const plain = node.op === "neq" ? Predicate.neq(node.field, raw[0]!) : Predicate.in(node.field, raw)
        return Predicate.or(compare, Predicate.and(Predicate.isNull(index), plain))
      }
    }
  }
  return visit(filter)
}

function assertSort(entity: EncryptionEntity, options: QueryOptions): void {
  const indexes = blindIndexFields(entity)
  for (const item of options.sort ?? []) {
    if (encryptedFieldsOf(entity).has(item.field) || indexes.has(item.field)) throw new ConfigurationError(`Entity "${entity.name}" field "${item.field}" cannot be sorted or used in a cursor: it is encrypted or a blind index, so stored order is not value order. Fix: sort by another field.`)
  }
}

/** A projection that reads an encrypted field also reads what the value is bound to; those extra columns are removed again. */
function widen(entity: EncryptionEntity, options: QueryOptions): { options: QueryOptions; added: string[] } {
  const selected = options.projection?.fields
  if (!selected?.some((field) => encryptedFieldsOf(entity).has(field))) return { options, added: [] }
  const added = [primaryKeyOf(entity), ...(entity.tenantField ? [entity.tenantField] : [])].filter((field) => !selected.includes(field))
  return { options: { ...options, projection: { ...options.projection!, fields: [...selected, ...added] } }, added }
}

type AnyMethod = (...args: unknown[]) => Promise<unknown>

/**
 * Field encryption around a storage repository, inside the durable codecs: callers and the codecs see plaintext, the table
 * holds envelopes. Without encrypted fields the repository is returned as is; with them and no encryption, it is refused.
 */
export function withFieldEncryption<R extends object>(repository: R, entity: EncryptionEntity, encryption: FieldEncryption | undefined): R {
  if (!hasEncryptedFields(entity)) return repository
  if (encryption === undefined) throw new ConfigurationError(`Entity "${entity.name}" has encrypted fields, but this persistence provider was built without fieldEncryption. Fix: pass fieldEncryption to createDrizzlePersistenceProvider.`)
  const source = repository as unknown as Record<string, AnyMethod | undefined>
  const wrapped: Record<string, AnyMethod> = {}
  const define = (name: string, handler: (method: AnyMethod, args: unknown[], session: FieldEncryptionSession) => Promise<unknown>): void => {
    const method = source[name]
    if (typeof method === "function") wrapped[name] = (...args) => handler((...next) => method.apply(repository, next), args, encryption.session())
  }
  const open = async (row: unknown, session: FieldEncryptionSession): Promise<unknown> => row === null || typeof row !== "object" ? row : openRow(entity, row as Row, session)
  const storedById = (id: unknown): Promise<Row | null> => source.findById!.call(repository, id) as Promise<Row | null>
  const stale = (options: UpdateWhereOptions): OptimisticConcurrencyError => new OptimisticConcurrencyError(`${entity.name} version mismatch: expected version ${options.optimisticConcurrency!.expectedVersion}`)

  const prepareInsert = async (data: Row, session: FieldEncryptionSession): Promise<Row> => {
    if (!writesSecret(entity, data)) return sealValues(entity, data, undefined, session)
    const key = primaryKeyOf(entity)
    // The id is bound into each value, so it is assigned here when the caller has not.
    const row = present(data[key]) ? data : { ...data, [key]: crypto.randomUUID() }
    return sealValues(entity, row, identityOf(entity, row), session)
  }

  define("findById", async (method, args, session) => open(await method(...args), session))
  define("findByIdForUpdate", async (method, args, session) => open(await method(...args), session))
  define("findOneWhere", async (method, [filter, ...rest], session) => open(await method(await sealFilter(entity, filter as PredicateNode, session), ...rest), session))
  define("countUpTo", async (method, [filter, ...rest], session) => method(filter === undefined ? undefined : await sealFilter(entity, filter as PredicateNode, session), ...rest))
  define("findMany", async (method, [input, ...rest], session) => {
    let options = input as QueryOptions | undefined
    let added: string[] = []
    if (options !== undefined) {
      assertSort(entity, options)
      ;({ options, added } = widen(entity, options))
      if (options.filter) options = { ...options, filter: await sealFilter(entity, options.filter, session) }
    }
    const result = await method(options, ...rest) as { rows: Row[] }
    const rows = await Promise.all(result.rows.map(async (row) => {
      const opened = await openRow(entity, row, session)
      for (const field of added) delete opened[field]
      return opened
    }))
    return { ...result, rows }
  })
  define("insert", async (method, [data, ...rest], session) => open(await method(await prepareInsert(data as Row, session), ...rest), session))
  define("bulkInsert", async (method, [data, ...rest], session) => {
    const result = await method(await Promise.all((data as Row[]).map((row) => prepareInsert(row, session))), ...rest)
    return Array.isArray(result) ? Promise.all(result.map((row) => open(row, session))) : result
  })
  define("update", async (method, [id, data, options, ...rest], session) => {
    let identity: Identity | undefined
    const key = primaryKeyOf(entity)
    const moves = entity.tenantField !== undefined && (data as Row)[entity.tenantField] !== undefined
    const needsRow = writesSecret(entity, data as Row) || moves
    const row = needsRow ? await storedById(id) : null
    if (needsRow && !row) {
      if ((options as UpdateWhereOptions | undefined)?.optimisticConcurrency) throw stale(options as UpdateWhereOptions)
      throw new NotFoundError(`${entity.name} record not found`)
    }
    assertBindingKept(entity, data as Row, (field) => field === key ? id : row?.[field])
    if (row && writesSecret(entity, data as Row)) identity = identityOf(entity, row)
    const values = touches(entity, data as Row) ? await sealValues(entity, data as Row, identity, session) : data
    return open(await method(id, values, options, ...rest), session)
  })
  for (const [name, missed, returnsRow] of [["updateOneWhere", { updatedCount: 0 }, false], ["updateOneWhereReturning", null, true], ["updateManyWhere", 0, false]] as const) {
    define(name, async (method, [filter, data, options, ...rest], session) => {
      let identity: Identity | undefined
      assertBindingKept(entity, data as Row, (field) => pinnedValue(filter as PredicateNode, field))
      if (writesSecret(entity, data as Row)) {
        const key = primaryKeyOf(entity)
        const id = pinnedValue(filter as PredicateNode, key)
        if (id === undefined) throw new ConfigurationError(`${name} writes an encrypted field of ${entity.name}, which is bound to one record, but the filter does not require "${key}" to equal one value. Fix: update one record at a time by its primary key.`)
        const row = await storedById(id)
        const tenant = entity.tenantField === undefined ? undefined : pinnedValue(filter as PredicateNode, entity.tenantField)
        if (!row && entity.tenantField !== undefined && tenant === undefined) {
          if ((options as UpdateWhereOptions | undefined)?.optimisticConcurrency) throw stale(options as UpdateWhereOptions)
          return missed
        }
        identity = identityOf(entity, row ?? { [key]: id, ...(entity.tenantField ? { [entity.tenantField]: tenant } : {}) })
      }
      const values = touches(entity, data as Row) ? await sealValues(entity, data as Row, identity, session) : data
      const result = await method(await sealFilter(entity, filter as PredicateNode, session, identity?.tenantId ?? undefined), values, options, ...rest)
      return returnsRow ? open(result, session) : result
    })
  }
  define("delete", async (method, args) => method(...args))
  define("deleteWhere", async (method, [filter, ...rest], session) => method(await sealFilter(entity, filter as PredicateNode, session), ...rest))
  return Object.freeze(wrapped) as R
}

export interface SealSemanticCommandsOptions {
  /** The registered descriptor of a command's entity, or `undefined` when the batch will refuse it anyway. */
  entityFor(ref: AtomicBatchEntityRef): EncryptionEntity | undefined
  readonly encryption: FieldEncryption | undefined
  /** The stored row of a record the batch updates or deletes, for the tenant its values are bound to. */
  findStored(entity: EncryptionEntity, id: string | number): Promise<Row | null>
}

/**
 * Semantic atomic-batch commands as the database receives them, sealed before the atomic unit opens. Commands of entities
 * without encrypted fields are returned as they are.
 */
export async function sealSemanticCommands(commands: readonly AtomicBatchCommand[], options: SealSemanticCommandsOptions): Promise<readonly AtomicBatchCommand[]> {
  const inserted = new Map<string, Row>()
  const sealed: AtomicBatchCommand[] = []
  let session: FieldEncryptionSession | undefined
  for (const command of commands) {
    const entity = command.kind === "insert" || command.kind === "update" || command.kind === "delete" || command.kind === "check" ? options.entityFor(command.entity) : undefined
    if (entity === undefined || !hasEncryptedFields(entity) || (command.kind !== "insert" && command.kind !== "update" && command.kind !== "delete" && command.kind !== "check")) {
      sealed.push(command)
      continue
    }
    if (options.encryption === undefined) throw new ConfigurationError(`Entity "${entity.name}" has encrypted fields, but this persistence provider was built without fieldEncryption. Fix: pass fieldEncryption to createDrizzlePersistenceProvider.`)
    session ??= options.encryption.session()
    const key = primaryKeyOf(entity)
    if (command.kind === "insert") {
      const values = command.values as Row
      if (writesSecret(entity, values) && !present(values[key])) throw new ConfigurationError(`Atomic insert into ${entity.name} writes an encrypted field without "${key}", which the value is bound to. Fix: assign the id in the command.`)
      if (present(values[key])) inserted.set(canonicalJsonString([entityKey(entity), String(values[key])]), values)
      sealed.push({ ...command, values: await sealValues(entity, values, writesSecret(entity, values) ? identityOf(entity, values) : undefined, session) })
      continue
    }
    const needsIdentity = command.kind === "update" && writesSecret(entity, command.values)
    let row: Row | null | undefined
    const pinned = entity.tenantField === undefined ? undefined : pinnedValue(command.condition, entity.tenantField)
    if (needsIdentity || (command.condition && entity.tenantField !== undefined && pinned === undefined)) {
      row = inserted.get(canonicalJsonString([entityKey(entity), String(command.id)])) ?? await options.findStored(entity, command.id)
      if (!row) throw new ConflictError(`The ${command.kind} of ${entity.name} matched no row; the batch was rolled back.`, { reason: "semantic-batch-miss", command: command.kind, entity: entity.name })
    }
    if (command.kind === "update") assertBindingKept(entity, command.values, (field) => field === key ? command.id : row?.[field] ?? (field === entity.tenantField ? pinned : undefined))
    const identity = needsIdentity ? identityOf(entity, row!) : undefined
    const hint = identity?.tenantId ?? (row && entity.tenantField !== undefined ? String(row[entity.tenantField]) : undefined)
    const condition = command.condition === undefined ? undefined : await sealFilter(entity, command.condition, session, hint)
    sealed.push({
      ...command,
      ...(condition === undefined ? {} : { condition }),
      ...(command.kind === "update" && touches(entity, command.values) ? { values: await sealValues(entity, command.values, identity, session) } : {}),
    })
  }
  return sealed
}
