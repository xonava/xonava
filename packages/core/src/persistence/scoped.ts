import { Predicate, type PredicateNode } from "../domain/predicate"
import { isAlwaysTrue, simplifyPredicate } from "../domain/predicateSimplifier"
import { encodeExecutionScopeId } from "../domain/executionScope"
import { ConfigurationError, UnsupportedCapabilityError, NotFoundError, TenantScopeViolationError, ImmutableFieldViolationError } from "../domain/errors"
import { ioArgs, type IoContext } from "../operation/deadline"
import type { EntityDescriptor } from "./provider"
import { isTenantScopedPersistenceProvider, supportsInteractiveTransactions } from "./provider"
import { registerTenantScopedProvider } from "./tenantScopeBrand"
import { registerDerivedPersistenceProvider } from "./persistenceRoot"
import { supportsSavepoints, type SavepointOptions, type SavepointProvider } from "./savepoint"
import type {
  AtomicBatchPlan,
  AtomicBatchProvider,
  AtomicBatchResult,
  TenantScopedAtomicBatchPlan,
  TenantScopedAtomicBatchProvider,
  TenantScopedAtomicBatchCommandProvider,
  PersistenceProvider,
  TenantScopedPersistenceProvider,
  InteractiveTransactionProvider,
  TransactionOptions,
  VersionedEntityDescriptor,
  UnversionedEntityDescriptor,
  VersionedRepository,
  UnversionedRepository,
  ReadRepository,
  InsertRepository,
  UpdateWhereOptions,
  DeleteOptions,
  QueryOptions,
  ListResult,
} from "./provider"
import { assertVersionedWriteHasExpectedVersion } from "./provider"
import {
  auditCommand,
  insertCommand,
  isAtomicBatchRowCommand,
  normalizeAtomicBatchCommand,
  outboxCommand,
  supportsSemanticAtomicBatch,
  withAtomicBatchCondition,
  type AtomicBatchCommand,
  type AtomicBatchCommandResult,
  type SemanticAtomicBatchProvider,
} from "./atomicBatchCommands"
import { stripWidenedFields, widenProjection } from "./projectionWidening"
import type { AuditRecord } from "../events/durability/audit"
import type { OutboxRecord } from "../events/durability/outbox"
import type {
  IdempotencyCommitItem,
  IdempotencyCompletion,
  IdempotencyPort,
  IdempotencyRequest,
  TransactionalIdempotencyPort,
  AtomicBatchIdempotencyPort,
} from "../events/durability/idempotency"

/** Framework-internal dynamic dispatch shape; never exported from the public port. */
interface FrameworkRepository<T, TId = string> extends ReadRepository<T, TId>, InsertRepository<T> {
  update(id: TId, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<T>
  updateOneWhere?(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<{ updatedCount: number }>
  updateOneWhereReturning?(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<T | null>
  updateManyWhere?(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<number>
  delete(id: TId, options?: DeleteOptions, io?: IoContext): Promise<void>
  deleteWhere?(filter: PredicateNode, options?: DeleteOptions, io?: IoContext): Promise<{ deletedCount: number }>
}

function internalRepositoryForDescriptor<T, TId = string>(
  provider: PersistenceProvider,
  entity: EntityDescriptor<T>,
): FrameworkRepository<T, TId> {
  const repository = entity.versionField
    ? provider.repository<T, TId>(entity as VersionedEntityDescriptor<T>)
    : provider.repository<T, TId>(entity as UnversionedEntityDescriptor<T>)
  return repository
}

function withTenantScope(filter: PredicateNode | undefined, tenantField: string, tenantId: string): PredicateNode {
  const tenantScope = Predicate.eq(tenantField, tenantId)
  return filter ? Predicate.and(filter, tenantScope) : tenantScope
}

function getPrimaryKey<T>(entity: EntityDescriptor<T>): keyof T & string {
  return entity.primaryKey ?? ("id" as keyof T & string)
}

function assertTenantFieldUnchanged<T>(data: Partial<T>, tenantField: keyof T & string, entityName: string): void {
  if (Object.prototype.hasOwnProperty.call(data, tenantField)) {
    throw new TenantScopeViolationError(
      `Update refused: it writes the tenant field "${String(tenantField)}" of entity "${entityName}", which the framework assigns and never lets an update change. ` +
      `Fix: remove "${String(tenantField)}" from the update values.`
    )
  }
}

function assertImmutableFieldsUnchanged<T>(data: Partial<T>, entity: EntityDescriptor<T>): void {
  if (!entity.immutableFields) return
  for (const field of entity.immutableFields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      throw new ImmutableFieldViolationError(
        `Cannot mutate immutable field "${String(field)}" on entity "${entity.name}".`
      )
    }
  }
}

function assertPrimaryKeyUnchanged<T>(data: Partial<T>, entity: EntityDescriptor<T>): void {
  const primaryKey = getPrimaryKey(entity)
  if (Object.prototype.hasOwnProperty.call(data, primaryKey)) {
    throw new ImmutableFieldViolationError(
      `Cannot mutate primary key field "${String(primaryKey)}" on entity "${entity.name}".`,
    )
  }
}

function assertVersionFieldUnchanged<T>(data: Partial<T>, entity: EntityDescriptor<T>): void {
  const versionField = entity.versionField
  if (versionField && Object.prototype.hasOwnProperty.call(data, versionField)) {
    throw new ImmutableFieldViolationError(
      `Cannot mutate version field "${String(versionField)}" on entity "${entity.name}".`,
    )
  }
}

function assertUpdateDataValid<T>(data: Partial<T>, entity: EntityDescriptor<T>): void {
  const tenantField = entity.tenantField
  if (tenantField) {
    assertTenantFieldUnchanged(data, tenantField, entity.name)
  }
  assertPrimaryKeyUnchanged(data, entity)
  assertVersionFieldUnchanged(data, entity)
  assertImmutableFieldsUnchanged(data, entity)
}

/** An append-only entity is not deletable through any path, not only through the HTTP delete route. */
function assertDeleteAllowed(entity: { name: string; deleteStrategy?: string }): void {
  if (entity.deleteStrategy === "forbidden") throw new ConfigurationError(`Delete refused: entity ${entity.name} is append-only, so rows are never removed. Fix: use another lifecycle for the entity, or record a reversing row instead.`)
}

function assertSafeDestructiveFilter(filter: PredicateNode, entityName: string): void {
  if (isAlwaysTrue(simplifyPredicate(filter))) {
    throw new ConfigurationError(
      `Destructive operation refused: it would target every row of ${entityName}. Fix: add a filter that selects the rows to change.`,
    )
  }
}

function assertScopedTenantInsert<T>(data: Partial<T>, tenantField: keyof T & string, tenantId: string, entityName: string): void {
  if (Object.prototype.hasOwnProperty.call(data, tenantField)) {
    const supplied = (data as Record<string, unknown>)[tenantField]
    if (supplied !== tenantId) {
      throw new TenantScopeViolationError(
        `Insert into "${entityName}" refused: tenant field "${String(tenantField)}" was set to a value other than the current tenant, and the framework assigns that field. ` +
        `Fix: omit "${String(tenantField)}" from the insert values, or write through the persistence provider of the owning tenant.`,
      )
    }
  }
}

function assertReturnedTenantRecord<T>(record: T | null, tenantField: string, tenantId: string, entityName: string): T | null {
  if (record === null) return null
  if (!record || typeof record !== "object" || (record as Record<string, unknown>)[tenantField] !== tenantId) {
    throw new TenantScopeViolationError(`Result refused: the persistence adapter returned a row of entity "${entityName}" outside the current tenant, so tenant isolation cannot be proven. Fix: make the adapter filter every query by the tenant field, and run the adapter conformance tests.`)
  }
  return record
}

function normalizeTenantRecord<T extends { tenantId?: string | null }>(
  record: T,
  tenantId: string,
  kind: string,
): T & { tenantId: string } {
  if (record.tenantId != null && record.tenantId !== tenantId) {
    throw new TenantScopeViolationError(
      `Batch refused: ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} belongs to a different tenant than the batch. Fix: stage the ${kind} through the persistence provider of its own tenant.`,
    )
  }
  return { ...record, tenantId }
}

/**
 * The relay rebuilds the published envelope from `record.scope`, so a tenant
 * batch may only stage events in that tenant's own execution scope, with a
 * consistent scope identity and (when present) provenance targeting it.
 */
function normalizeTenantOutboxRecord(record: OutboxRecord, tenantId: string): OutboxRecord & { tenantId: string } {
  const scope: unknown = record.scope
  if (!scope || typeof scope !== "object" || (scope as { kind?: unknown }).kind !== "tenant" || (scope as { tenantId?: unknown }).tenantId !== tenantId) {
    throw new TenantScopeViolationError(`Batch refused: an outbox record belongs to a different tenant than the batch. Fix: stage the outbox record through the persistence provider of its own tenant.`)
  }
  const expectedScopeId = encodeExecutionScopeId({ kind: "tenant", tenantId })
  if (record.scopeId !== expectedScopeId) {
    throw new TenantScopeViolationError(`Outbox record refused: its scope identity does not name the tenant of this batch. Fix: build the record from the request context of the same tenant.`)
  }
  if (record.provenance !== undefined) {
    const target: unknown = (record.provenance as { target?: unknown } | null)?.target
    const targetScope = target && typeof target === "object" ? (target as { scope?: unknown }).scope : undefined
    let targetScopeId: string | undefined
    try {
      targetScopeId = targetScope ? encodeExecutionScopeId(targetScope as OutboxRecord["scope"]) : undefined
    } catch {
      targetScopeId = undefined
    }
    if (targetScopeId !== expectedScopeId || (target as { scopeId?: unknown }).scopeId !== expectedScopeId) {
      throw new TenantScopeViolationError(`Outbox record refused: its authority provenance targets a different tenant than this batch. Fix: build the provenance from the request context of the same tenant.`)
    }
  }
  return normalizeTenantRecord<OutboxRecord>(record, tenantId, "outbox record")
}

/**
 * The execution scope id of a tenant (`fscope:v1:<base64url canonical JSON>`). It is exactly what an HTTP request's
 * `requestContext.scopeId` is for that tenant, so every idempotency scope and cache tag a tenant owns is rooted in it.
 */
function tenantScopeIdPrefix(tenantId: string): string {
  return encodeExecutionScopeId({ kind: "tenant", tenantId })
}

/**
 * True when `value` is the tenant's scope id itself or the scope id followed by `:` and a suffix. This is an exact prefix
 * comparison against the encoded id, never a parse: another tenant's id, a longer id that merely shares the leading
 * characters (no `:` boundary) and any other encoding (such as the removed `tenant:<len>:<id>` form) are all refused.
 */
function isOwnedByTenantScope(value: unknown, tenantId: string): boolean {
  if (typeof value !== "string") return false
  let prefix: string
  try {
    prefix = tenantScopeIdPrefix(tenantId)
  } catch {
    // A tenant id that has no execution scope id (blank or oversized) owns nothing.
    return false
  }
  return value === prefix || value.startsWith(`${prefix}:`)
}

export function assertTenantIdempotencyScope(scope: string, tenantId: string): void {
  if (!isOwnedByTenantScope(scope, tenantId)) {
    throw new TenantScopeViolationError(
      `Idempotency scope refused: it does not belong to the current tenant. Fix: derive the scope with the framework scope encoder from the current request context.`,
    )
  }
}

/**
 * Encodes a cache tag in the tenant's execution scope namespace (`<fscope id>:<tag>`). Readers and writers must both use
 * this form for tenant-owned tags so a tenant-scoped atomic batch can advance the generation the tenant's cache entries read.
 */
export function encodeTenantCacheTag(tenantId: string, tag: string): string {
  return `${tenantScopeIdPrefix(tenantId)}:${tag}`
}

/** Rejects cache-generation tags that are global or belong to another tenant. */
export function assertTenantCacheTag(tag: string, tenantId: string): void {
  if (!isOwnedByTenantScope(tag, tenantId)) {
    throw new TenantScopeViolationError(
      `Cache generation refused: tag "${String(tag)}" is not in the current tenant namespace. Fix: build the tag with the framework tenant cache tag helper.`,
    )
  }
}

/** Tenant attenuation preserves only durable commit operations that carry a scope. */
export type TenantScopedIdempotencyPort<TResult, TPort extends IdempotencyPort<TResult>> =
  IdempotencyPort<TResult>
  & (TPort extends TransactionalIdempotencyPort<TResult> ? Pick<TransactionalIdempotencyPort<TResult>, "markCommittedInTransaction"> : object)
  & (TPort extends AtomicBatchIdempotencyPort<TResult> ? Pick<AtomicBatchIdempotencyPort<TResult>, "createCommitBatchItem"> : object)

export function createTenantScopedIdempotencyPort<TResult, TPort extends IdempotencyPort<TResult>>(
  base: TPort,
  tenantId: string,
): TenantScopedIdempotencyPort<TResult, TPort> {
  const validateRequest = (request: IdempotencyRequest): void => {
    assertTenantIdempotencyScope(request.scope, tenantId)
  }
  const validateCompletion = (completion: IdempotencyCompletion<TResult>): void => {
    assertTenantIdempotencyScope(completion.scope, tenantId)
  }
  // Copy only the tenant-safe base operations. In particular, do not spread
  // finalizer methods: their claim API has no tenant parameter and cannot be
  // safely attenuated here.
  const scoped = {
    acquire: async (request: IdempotencyRequest) => {
      validateRequest(request)
      return base.acquire(request)
    },
    renew: async (lease: Parameters<TPort["renew"]>[0]) => {
      validateRequest(lease)
      return base.renew(lease)
    },
    complete: async (completion: IdempotencyCompletion<TResult>) => {
      validateCompletion(completion)
      return base.complete(completion)
    },
  } as TPort & Partial<TransactionalIdempotencyPort<TResult> & AtomicBatchIdempotencyPort<TResult>>

  if (typeof base.abandon === "function") {
    const abandon = base.abandon.bind(base)
    scoped.abandon = async (lease: Parameters<NonNullable<TPort["abandon"]>>[0]) => {
      validateRequest(lease)
      return abandon(lease)
    }
  }

  if (typeof (base as Partial<TransactionalIdempotencyPort<TResult>>).markCommittedInTransaction === "function") {
    scoped.markCommittedInTransaction = async (completion: IdempotencyCommitItem, persistence: PersistenceProvider) => {
      assertTenantIdempotencyScope(completion.scope, tenantId)
      return (base as unknown as TransactionalIdempotencyPort<TResult>).markCommittedInTransaction(completion, persistence)
    }
  }
  if (typeof (base as Partial<AtomicBatchIdempotencyPort<TResult>>).createCommitBatchItem === "function") {
    scoped.createCommitBatchItem = (completion: IdempotencyCommitItem) => {
      assertTenantIdempotencyScope(completion.scope, tenantId)
      return (base as unknown as AtomicBatchIdempotencyPort<TResult>).createCommitBatchItem(completion)
    }
  }
  return scoped as TenantScopedIdempotencyPort<TResult, TPort>
}

/**
 * Attenuates one semantic command to a tenant, with the same rules the opaque batch applies. It throws
 * `TenantScopeViolationError` before anything is executed; it never rewrites a command into another tenant's.
 * - A row command (a write or a check) must name an entity with a `tenantField` (a global entity is refused).
 * - insert: the tenant field is injected, or verified when supplied.
 * - update, delete and check: the tenant predicate is ANDed into the condition, so the database applies it with the write;
 *   an update may not set the tenant field.
 * - audit and outbox records are bound to the tenant; cache tags and idempotency scopes must be tenant-owned.
 */
function scopeSemanticCommandToTenant(command: AtomicBatchCommand, tenantId: string): AtomicBatchCommand {
  if (isAtomicBatchRowCommand(command)) {
    const tenantField = command.entity.tenantField
    if (tenantField === undefined) {
      throw new TenantScopeViolationError(
        `${command.kind === "check" ? "Check" : "Write"} refused: global entity "${command.entity.name}" cannot be ${command.kind === "check" ? "checked" : "written"} through tenant-scoped persistence. ` +
        "Fix: use an explicit platform-scoped provider and authorize the required global capability.",
      )
    }
    if (command.kind === "insert") {
      const supplied = command.values[tenantField]
      if (supplied !== undefined && supplied !== tenantId) {
        throw new TenantScopeViolationError(`Insert refused: the tenant field of "${command.entity.name}" names another tenant than the current one. Fix: omit the tenant field, which the framework assigns.`)
      }
      return insertCommand({ entity: command.entity, values: { ...command.values, [tenantField]: tenantId } })
    }
    if (command.kind === "update" && Object.prototype.hasOwnProperty.call(command.values, tenantField)) {
      throw new TenantScopeViolationError(`Update refused: it writes the tenant field "${tenantField}" of entity "${command.entity.name}", which the framework assigns and never lets an update change. Fix: remove "${tenantField}" from the update values.`)
    }
    const own = Predicate.eq(tenantField, tenantId)
    return withAtomicBatchCondition(command, command.condition === undefined ? own : Predicate.and(command.condition, own))
  }
  switch (command.kind) {
    case "audit": return auditCommand(normalizeTenantRecord<AuditRecord>(command.record, tenantId, "audit record"))
    case "outbox": return outboxCommand(normalizeTenantOutboxRecord(command.record, tenantId))
    case "cacheGeneration":
      assertTenantCacheTag(command.tag, tenantId)
      return command
    case "idempotencyCommit":
      assertTenantIdempotencyScope(command.commit.scope, tenantId)
      return command
  }
}

export function createTenantScopedPersistenceProvider<TTenantId extends string>(
  base: PersistenceProvider,
  tenantId: TTenantId,
): TenantScopedPersistenceProvider<TTenantId> {
  if (isTenantScopedPersistenceProvider(base)) {
    if (base.tenantId !== tenantId) {
      throw new TenantScopeViolationError(
        `Rescope refused: tenant persistence cannot move from one tenant to another. Fix: create a new tenant-scoped provider from the unscoped base persistence for the other tenant.`,
      )
    }
    return base as TenantScopedPersistenceProvider<TTenantId>
  }

  const scoped = {
    dialect: base.dialect,
    tenantId,
    scope: Object.freeze({ kind: "tenant" as const, tenantId }),
    capabilities: base.capabilities.atomicBatch
      ? { ...base.capabilities, atomicBatchScope: "tenant-scoped" }
      : base.capabilities,
    repository<T, TId = string>(entity: EntityDescriptor<T>): FrameworkRepository<T, TId> {
      const tenantField = entity.tenantField

      if (!tenantField) {
        throw new TenantScopeViolationError(
          `Access refused: global entity "${entity.name}" cannot be accessed through tenant-scoped persistence. ` +
          "Fix: use an explicit platform-scoped provider and authorize the required global capability.",
        )
      }

      const repo = internalRepositoryForDescriptor<T, TId>(base, entity)

      const primaryKey = getPrimaryKey(entity)

      const common = {
        async findById(id: TId, io?: IoContext): Promise<T | null> {
          const filter = withTenantScope(Predicate.eq(primaryKey, id as never), tenantField, tenantId)
          if (repo.findOneWhere) {
            return assertReturnedTenantRecord(await repo.findOneWhere(filter, ...ioArgs(io)), tenantField, tenantId, entity.name)
          }
          const result = await repo.findMany({ filter, pagination: { kind: "offset", page: 1, pageSize: 1 } }, ...ioArgs(io))
          return assertReturnedTenantRecord(result.rows[0] ?? null, tenantField, tenantId, entity.name)
        },
        async findOneWhere(filter: PredicateNode, io?: IoContext): Promise<T | null> {
          const scopedFilter = withTenantScope(filter, tenantField, tenantId)
          if (repo.findOneWhere) {
            return assertReturnedTenantRecord(await repo.findOneWhere(scopedFilter, ...ioArgs(io)), tenantField, tenantId, entity.name)
          }
          const result = await repo.findMany({ filter: scopedFilter, pagination: { kind: "offset", page: 1, pageSize: 1 } }, ...ioArgs(io))
          return assertReturnedTenantRecord(result.rows[0] ?? null, tenantField, tenantId, entity.name)
        },
        ...(repo.countUpTo
          ? { async countUpTo(filter: PredicateNode | undefined, limit: number, io?: IoContext): Promise<number> { return repo.countUpTo!(withTenantScope(filter, tenantField, tenantId), limit, ...ioArgs(io)) } }
          : {}),
        async findMany(options?: QueryOptions, io?: IoContext): Promise<ListResult<T>> {
          const widened = widenProjection(options, [tenantField])
          const result = await repo.findMany({
            ...widened.options,
            filter: withTenantScope(options?.filter, tenantField, tenantId),
          }, ...ioArgs(io))
          for (const row of result.rows) assertReturnedTenantRecord(row, tenantField, tenantId, entity.name)
          if (widened.stripFields.size === 0) return result
          return { ...result, rows: result.rows.map((row) => stripWidenedFields(row, widened.stripFields)) }
        },
        async insert(data: Partial<T>, io?: IoContext): Promise<T> {
          assertScopedTenantInsert(data, tenantField, tenantId, entity.name)
          return assertReturnedTenantRecord(await repo.insert({
            ...data,
            [tenantField]: tenantId,
          }, ...ioArgs(io)), tenantField, tenantId, entity.name) as T
        },
        async update(id: TId, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<T> {
          assertUpdateDataValid(data, entity)
          assertVersionedWriteHasExpectedVersion(entity as EntityDescriptor<unknown>, options)

          if (!repo.updateOneWhereReturning) {
            throw new UnsupportedCapabilityError(
              `Scoped update by ID is not supported by the ${entity.name} repository adapter. ` +
              "Exact post-mutation row semantics require updateOneWhereReturning; an update-then-read fallback could observe a concurrent writer."
            )
          }
          const updated = await repo.updateOneWhereReturning(
            withTenantScope(Predicate.eq(primaryKey, id as never), tenantField, tenantId),
            data,
            options,
            ...ioArgs(io),
          )
          if (!updated) {
            throw new NotFoundError(`Scoped update failed: ${entity.name} not found`, { entity: entity.name, id })
          }
          return assertReturnedTenantRecord(updated, tenantField, tenantId, entity.name) as T
        },
        async updateOneWhere(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<{ updatedCount: number }> {
          assertUpdateDataValid(data, entity)
          assertSafeDestructiveFilter(filter, entity.name)
          assertVersionedWriteHasExpectedVersion(entity as EntityDescriptor<unknown>, options)

          const scopedFilter = withTenantScope(filter, tenantField, tenantId)
          if (repo.updateOneWhere) {
            return repo.updateOneWhere(scopedFilter, data, options, ...ioArgs(io))
          }
          throw new UnsupportedCapabilityError(
            `updateOneWhere is not supported by the ${entity.name} repository adapter. Fix: implement it on the adapter, or update by id with optimistic concurrency.`,
          )
        },
        updateOneWhereReturning: async (filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<T | null> => {
            assertUpdateDataValid(data, entity)
            assertSafeDestructiveFilter(filter, entity.name)
            assertVersionedWriteHasExpectedVersion(entity as EntityDescriptor<unknown>, options)

            const scopedFilter = withTenantScope(filter, tenantField, tenantId)
            if (!repo.updateOneWhereReturning) {
              throw new UnsupportedCapabilityError(`updateOneWhereReturning is not supported by the ${entity.name} repository adapter. Fix: implement it on the adapter, or update by id and read the row back.`)
            }
            return assertReturnedTenantRecord(await repo.updateOneWhereReturning(scopedFilter, data, options, ...ioArgs(io)), tenantField, tenantId, entity.name)
        },
        async updateManyWhere(filter: PredicateNode, data: Partial<T>, options?: UpdateWhereOptions, io?: IoContext): Promise<number> {
          assertUpdateDataValid(data, entity)
          assertSafeDestructiveFilter(filter, entity.name)
          if (entity.versionField) {
            throw new UnsupportedCapabilityError(
              `updateManyWhere is not supported for versioned entity ${entity.name}. ` +
              "Fix: use individual updates with optimistic concurrency.",
            )
          }
          assertVersionedWriteHasExpectedVersion(entity as EntityDescriptor<unknown>, options)

          const scopedFilter = withTenantScope(filter, tenantField, tenantId)
          if (repo.updateManyWhere) {
            return repo.updateManyWhere(scopedFilter, data, options, ...ioArgs(io))
          }
          throw new UnsupportedCapabilityError(
            `updateManyWhere is not supported by the ${entity.name} repository adapter. ` +
            "Fix: use a loop with individual updates, or implement updateManyWhere on the adapter.",
          )
        },
        async delete(id: TId, options?: DeleteOptions, io?: IoContext): Promise<void> {
          assertDeleteAllowed(entity)
          assertVersionedWriteHasExpectedVersion(entity as EntityDescriptor<unknown>, options, false)
          if (!repo.deleteWhere) {
            throw new UnsupportedCapabilityError(
              `Scoped delete by ID is not supported by the ${entity.name} repository adapter. Fix: implement it on the adapter, or delete with deleteWhere if the adapter supports it.`
            )
          }
          const result = await repo.deleteWhere(
            withTenantScope(Predicate.eq(primaryKey, id as never), tenantField, tenantId),
            options,
            ...ioArgs(io),
          )
           if (result.deletedCount === 0 && !options?.idempotent) {
             throw new NotFoundError(`Scoped delete failed: ${entity.name} not found`, { entity: entity.name, id })
           }
          return
        },
        async deleteWhere(filter: PredicateNode, options?: DeleteOptions, io?: IoContext): Promise<{ deletedCount: number }> {
          assertDeleteAllowed(entity)
          assertSafeDestructiveFilter(filter, entity.name)
          assertVersionedWriteHasExpectedVersion(entity as EntityDescriptor<unknown>, options, false)
          const scopedFilter = withTenantScope(filter, tenantField, tenantId)
          if (repo.deleteWhere) {
            return repo.deleteWhere(scopedFilter, options, ...ioArgs(io))
          }
          throw new UnsupportedCapabilityError(
            `deleteWhere is not supported by the ${entity.name} repository adapter. Fix: implement deleteWhere on the adapter, or delete by id.`,
          )
        },
        ...(repo.bulkInsert != null && {
          bulkInsert: async (data: Partial<T>[], io?: IoContext) => {
            const normalized = data.map((row) => {
              assertScopedTenantInsert(row, tenantField, tenantId, entity.name)
              assertPrimaryKeyUnchanged(row, entity)
              assertVersionFieldUnchanged(row, entity)
              assertImmutableFieldsUnchanged(row, entity)
              return {
                ...row,
                [tenantField]: tenantId,
              }
            })
            const rows = await repo.bulkInsert!(normalized, ...ioArgs(io))
            for (const row of rows) assertReturnedTenantRecord(row, tenantField, tenantId, entity.name)
            return rows
          },
        }),
      }

      if (entity.versionField) {
        const { updateManyWhere: _removed, ...versioned } = common
        return versioned
      }
      return common
    },
  } satisfies TenantScopedPersistenceProvider<TTenantId>

  const atomicBase = base as Partial<AtomicBatchProvider & TenantScopedAtomicBatchCommandProvider>
  if (typeof atomicBase.executeAtomicBatch === "function") {
    const atomicScoped: typeof scoped & {
      commandEncoder?: TenantScopedAtomicBatchProvider["commandEncoder"]
      executeAtomicBatch?: TenantScopedAtomicBatchProvider["executeAtomicBatch"]
    } = scoped
    const commandEncoder = atomicBase.createTenantScopedCommandEncoder?.(tenantId)
    if (commandEncoder) atomicScoped.commandEncoder = commandEncoder
    atomicScoped.executeAtomicBatch = async (plan: TenantScopedAtomicBatchPlan<unknown>, io?: IoContext): Promise<AtomicBatchResult> => {
      if (!commandEncoder) {
        throw new ConfigurationError(
          "Tenant-scoped atomic batches require an adapter-owned command encoder.",
        )
      }

      const encodedPlan: AtomicBatchPlan<unknown> = {
        ...plan,
        items: plan.items.map((item) => {
          if (item.kind === "command") {
            return { kind: "command", command: commandEncoder.encode(item.command) }
          }
          if (item.kind === "audit") {
            return { kind: "audit", record: normalizeTenantRecord<AuditRecord>(item.record, tenantId, "audit record") }
          }
          if (item.kind === "outbox") {
            return { kind: "outbox", record: normalizeTenantOutboxRecord(item.record, tenantId) }
          }
          if (item.kind === "cache-generation") {
            assertTenantCacheTag(item.tag, tenantId)
            return { kind: "cache-generation", tag: item.tag }
          }
          if (item.kind === "idempotency") {
            assertTenantIdempotencyScope(item.commit.scope, tenantId)
            return { kind: "idempotency", commit: item.commit }
          }
          // An unrecognised item must not be rewritten into another kind and executed.
          throw new ConfigurationError(`Atomic batch refused: an item has an unknown kind. Fix: stage only insert, update, delete, audit, outbox, idempotency and cache generation items.`)
        }),
      }
      return atomicBase.executeAtomicBatch!(encodedPlan, ...ioArgs(io))
    }
  }

  if (supportsSemanticAtomicBatch(base)) {
    const semanticBase: SemanticAtomicBatchProvider = base
    const semanticScoped: typeof scoped & { executeSemanticAtomicBatch?: SemanticAtomicBatchProvider["executeSemanticAtomicBatch"] } = scoped
    semanticScoped.executeSemanticAtomicBatch = async (items: readonly AtomicBatchCommand[], io?: IoContext): Promise<readonly AtomicBatchCommandResult[]> => {
      // Every command is validated and attenuated before the first one reaches the adapter.
      const attenuated = items.map((item) => scopeSemanticCommandToTenant(normalizeAtomicBatchCommand(item), tenantId))
      return semanticBase.executeSemanticAtomicBatch(Object.freeze(attenuated), ...ioArgs(io))
    }
  }

  const interactiveBase = base as Partial<InteractiveTransactionProvider>
  if (typeof interactiveBase.runInTransaction === "function") {
    const interactiveScoped: typeof scoped & {
      runInTransaction?: InteractiveTransactionProvider["runInTransaction"]
    } = scoped
    interactiveScoped.runInTransaction = async <TResult>(
      work: (transactionScoped: PersistenceProvider) => Promise<TResult>,
      options?: TransactionOptions,
    ): Promise<TResult> => interactiveBase.runInTransaction!(
      (transactionBase) => work(createTenantScopedPersistenceProvider(transactionBase, tenantId)),
      options,
    )
  }

  // A savepoint opened on a tenant-scoped provider hands its work the same tenant attenuation: the savepoint's provider is the
  // adapter's, wrapped again, so no repository of it escapes the tenant predicate.
  if (supportsSavepoints(base)) {
    const savepointBase: SavepointProvider = base
    const savepointScoped: typeof scoped & { runInSavepoint?: SavepointProvider["runInSavepoint"] } = scoped
    savepointScoped.runInSavepoint = async <TResult>(
      work: (savepointScope: PersistenceProvider) => Promise<TResult>,
      options?: SavepointOptions,
    ): Promise<TResult> => savepointBase.runInSavepoint(
      (savepointBase) => work(createTenantScopedPersistenceProvider(savepointBase, tenantId)),
      options,
    )
  }

  // The provider's identity and attenuation surface must not be rewritable
  // after it has been recognized as tenant-scoped.
  registerTenantScopedProvider(scoped)
  registerDerivedPersistenceProvider(scoped, base)
  return Object.freeze(scoped)
}

export function createTenantScopedInteractiveTransactionProvider(
  base: InteractiveTransactionProvider,
  tenantId: string,
): InteractiveTransactionProvider {
  const scoped = createTenantScopedPersistenceProvider(base, tenantId)
  if (!supportsInteractiveTransactions(scoped)) {
    throw new ConfigurationError("Interactive transaction capability was lost while attenuating tenant persistence, so transactions would silently stop. Fix: attenuate a provider that keeps its transaction method.")
  }
  return scoped
}
