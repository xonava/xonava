import { DEFAULT_MAX_PAGE_SIZE } from "../drizzle-shared/pagination"
import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { assertEncryptedTable } from "../drizzle-shared/encryptedTable"
import { discardAuditLinks, flushAuditLinks } from "../drizzle-shared/auditInline"
import { resolveMemberships, type ResolvedMemberships } from "../drizzle-shared/membership"
import { assertRegisteredEncryption, sealSemanticCommands, storageViewOf, type FieldEncryption } from "@xonava/core/encryption"
import { getTableConfig, type AnyPgTable, type PgTransactionConfig } from "drizzle-orm/pg-core"
import type { InteractiveTransactionProvider, TransactionOptions, PersistenceProvider, SemanticAtomicBatchProvider, AtomicBatchCommand } from "@xonava/core/persistence"
import type { PersistenceCapabilities, RepositoryReadSource } from "@xonava/core/persistence"
import { assertRepositoryReadSource, type SavepointProvider } from "@xonava/core/persistence"
import { runDrizzleSavepoint } from "../drizzle-shared/savepoint"
import type { EntityDescriptor, UnversionedEntityDescriptor, UnversionedRepository, VersionedEntityDescriptor, VersionedRepository } from "@xonava/core/persistence"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { createDrizzleRepository } from "./drizzleRepository"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import { CachePrefixLedger, resolveRegistration, type RegistrableEntity } from "../drizzle-shared/entityRegistration"
import { ConfigurationError } from "@xonava/core/domain"
import type { IoContext } from "@xonava/core/operation"
import { sql } from "drizzle-orm"
import { pgRawDatabases, pgSessions } from "./pgSessions"
import { assertTransactionIoActive, classifyTransactionFailure, effectiveTransactionTimeoutMs, statementTimeoutMs, validateTransactionTimeout } from "../drizzle-shared/transactionOutcome"
import { createPgSession, type PgDatabaseLike } from "./pgSession"
import { applySemanticCommands, validateSemanticCommands } from "../drizzle-shared/semanticBatch"
import { createPgSemanticDialect, type PgSemanticBatchTables } from "./pgSemanticBatch"
import type { PgRowSecuritySession } from "./rowSecurity"

/** The session of a provider this adapter built. A tenant-scoped, plan-constrained or deadline-guarded view of it is not such a provider. */
export function getDrizzleSession(provider: PersistenceProvider): DrizzleSessionLike {
  return pgSessions.exact(provider)
}

export interface EntityMapping {
  table: AnyPgTable
  columnMap: DrizzleColumnMap
  /** The registered descriptor. Semantic atomic batches check each command's entity reference against it. */
  entity?: EntityDescriptor<Record<string, unknown>>
  /** The membership fields, resolved against this registry when the mapping is used. */
  memberships?: () => ResolvedMemberships | undefined
}

export class DrizzleEntityRegistry {
  private mappings = new Map<string, EntityMapping>()
  private cachePrefixes = new CachePrefixLedger()

  /**
   * Accepts a persistence descriptor or a compiled `defineEntity()` definition.
   * A compiled entity's resolved cache key prefix must be unique across the registry.
   */
  register<T>(input: RegistrableEntity<T>, table: AnyPgTable, columnMap: DrizzleColumnMap, namespace?: string): this {
    const { descriptor: entity, cachePrefix } = resolveRegistration(input)
    const key = namespace ? `${namespace}:${entity.name}` : entity.name
    validateEntityRegistration(entity, columnMap, key)
    assertEncryptedTable(entity as never, key, columnMap, () => getTableConfig(table))
    if (this.mappings.has(key)) {
      throw new ConfigurationError(`Entity "${key}" is already registered in the Drizzle entity registry, so a second registration would replace its mapping. Fix: register each entity key once.`)
    }
    this.cachePrefixes.assertAvailable(cachePrefix)
    this.cachePrefixes.claim(cachePrefix)
    this.mappings.set(key, { table, columnMap, entity: entity as unknown as EntityDescriptor<Record<string, unknown>>, ...(entity.memberships === undefined ? {} : { memberships: () => resolveMemberships(entity, { table, columnMap }, (name, namespace) => this.get(name, namespace)) }) })
    return this
  }

  get(entityName: string, namespace?: string): EntityMapping | undefined {
    const key = namespace ? `${namespace}:${entityName}` : entityName
    return this.mappings.get(key)
  }
}

function validateEntityRegistration<T>(
  entity: EntityDescriptor<T>,
  columnMap: DrizzleColumnMap,
  key: string,
): void {
  if (!entity || typeof entity.name !== "string" || entity.name.trim() === "") {
    throw new ConfigurationError(`Drizzle registry registration "${key}" requires a non-empty entity name.`)
  }
  if (!entity.fields || typeof entity.fields !== "object" || Object.keys(entity.fields).length === 0) {
    throw new ConfigurationError(`Entity "${key}" must declare fields before registration.`)
  }
  for (const mapKey of Object.keys(columnMap)) {
    if (mapKey === "") {
      throw new ConfigurationError(`Entity "${key}" declares a column map entry with an empty field or column name. Fix: map every field to a non-empty column key.`)
    }
  }
  const declaredFields = Object.keys(entity.fields)
  const missingFields = declaredFields.filter((field) => !Object.prototype.hasOwnProperty.call(columnMap, field))
  if (missingFields.length > 0) {
    throw new ConfigurationError(`Entity "${key}" column map is missing fields: ${missingFields.join(", ")}, so they could not be read or written. Fix: map every declared field to a table column.`)
  }
  const primaryKey = entity.primaryKey ?? ("id" as string)
  if (!declaredFields.includes(String(primaryKey))) {
    throw new ConfigurationError(`Entity "${key}" primary key "${String(primaryKey)}" is not a declared field. Fix: set entity.primaryKey to a field listed in entity.fields.`)
  }
  if (entity.versionField !== undefined && !declaredFields.includes(String(entity.versionField))) {
    throw new ConfigurationError(`Entity "${key}" version field "${String(entity.versionField)}" is not a declared field. Fix: set entity.versionField to a field listed in entity.fields.`)
  }
}

interface PgEntityRegistry {
  get(entityName: string, namespace?: string): EntityMapping | undefined
}

interface PgProviderArgs extends PgSemanticBatchTables {
  db: PgDatabaseLike
  registry: PgEntityRegistry
  constraintMap?: Record<string, string>
  limits?: { maxPageSize?: number }
  /**
   * What the connection behind `db` proves for a declared read consistency (`primaryReadSource()` or `replicaReadSource(lag)`
   * from `@xonava/core/persistence`). Omitted: a repository proves `strong` only, as before. Inside `runInTransaction` a primary
   * serves every class from the transaction; a replica refuses them.
   */
  readSource?: RepositoryReadSource
  /** Field-level encryption (`createFieldEncryption`); required by entities with `encrypted` fields. */
  fieldEncryption?: FieldEncryption
  /**
   * PostgreSQL row level security (opt-in; `definePgRowSecurity(...).session(...)`). Every repository call and transaction then runs in a
   * transaction that sets the caller's context first. Stores outside this provider see no protected rows.
   */
  rowSecurity?: PgRowSecuritySession
}

function validatePgConfiguredLimit(name: "maxPageSize", value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0)) {
    throw new ConfigurationError(`PostgreSQL ${name} must be a finite positive integer`)
  }
  return value
}

export function createDrizzlePersistenceProvider(args: PgProviderArgs): InteractiveTransactionProvider {
  const maxPageSize = validatePgConfiguredLimit("maxPageSize", args.limits?.maxPageSize)
  const readSource = assertRepositoryReadSource(args.readSource)
  const baseCapabilities: PersistenceCapabilities = {
    interactiveTransactions: true,
    atomicBatch: false,
    durableCodecs: true,
    ...(args.fieldEncryption ? { fieldEncryption: args.fieldEncryption } : {}),
    returningInsert: true,
    readSessions: false,
    jsonQueries: true,
    // The supported application PG schema maps numeric columns to number mode.
     exactDecimal: false,
    persistentConnection: true,
    conditionalAbacUpdate: true,
    // TransactionOptions.timeoutMs is enforced with SET LOCAL statement_timeout.
    transactionTimeouts: true,
    maxPageSize: maxPageSize ?? DEFAULT_MAX_PAGE_SIZE,
    execution: Object.freeze({
      "transaction.interactive": { status: "proven" },
      "transaction.savepoint": { status: "proven" },
      "transaction.atomicBatch": { status: "unsupported" },
      "locking.pessimistic": { status: "unsupported" },
      "bulk.versioned.atomic": { status: "unsupported" },
      "bulk.versioned.partial": { status: "unsupported" },
      "read.streaming": { status: "unsupported" },
      "read.boundedPagedScan": { status: "proven" },
    }),
  }

  // The semantic batch opens its own transaction, so only the provider outside one offers it; inside runInTransaction the
  // work already has a transaction and writes through repositories.
  const capabilities: PersistenceCapabilities = args.auditInline !== undefined && args.auditSealer !== undefined ? { ...baseCapabilities, auditInlineLink: true } : baseCapabilities
  const rootCapabilities: PersistenceCapabilities = { ...capabilities, semanticAtomicBatch: true }

  function createScopedProvider(txDb: PgDatabaseLike, inTransaction: boolean): InteractiveTransactionProvider {
    const session = createPgSession(txDb)
    function buildRepository<T, TId>(entity: EntityDescriptor<T>, over: DrizzleSessionLike, readInTransaction: boolean): VersionedRepository<T, TId> | UnversionedRepository<T, TId> {
      const mapping = args.registry.get(entity.name, entity.namespace)
      if (!mapping) throw new ConfigurationError(`Entity "${entity.name}" is not registered in the Drizzle entity registry, so it has no table mapping. Fix: register the entity with the persistence provider registry before use.`)
      if (mapping.entity) assertRegisteredEncryption(mapping.entity, entity as never)
      return createDrizzleRepository({
        fieldEncryption: args.fieldEncryption,
        db: over,
        table: mapping.table,
        entity,
        memberships: mapping.memberships?.(),
        columnMap: mapping.columnMap,
        ...(capabilities.maxPageSize !== undefined ? { maxPageSize: capabilities.maxPageSize } : {}),
        ...(args.constraintMap !== undefined ? { constraintMap: args.constraintMap } : {}),
        readSource,
        inTransaction: readInTransaction,
      }) as VersionedRepository<T, TId> | UnversionedRepository<T, TId>
    }
    function repository<T, TId = string>(entity: VersionedEntityDescriptor<T>): VersionedRepository<T, TId>
    function repository<T, TId = string>(entity: UnversionedEntityDescriptor<T>): UnversionedRepository<T, TId>
    function repository<T, TId = string>(entity: EntityDescriptor<T>): VersionedRepository<T, TId> | UnversionedRepository<T, TId> {
      const direct = buildRepository<T, TId>(entity, session, inTransaction)
      const rowSecurity = args.rowSecurity
      if (rowSecurity === undefined || inTransaction) return direct
      // Outside a transaction each call gets its own, with the context set first. `inTransaction` stays false: the caller declared no
      // transaction, so a read class is proven by the read source exactly as without row security.
      return new Proxy(direct, {
        get(target, property) {
          const member: unknown = Reflect.get(target, property)
          if (typeof member !== "function") return member
          return (...values: unknown[]) => transact(async (tx) => {
            const scoped = buildRepository<T, TId>(entity, createPgSession(tx), false)
            return await (Reflect.get(scoped, property) as (...args: unknown[]) => Promise<unknown>).apply(scoped, values)
          })
        },
      })
    }
    /** One database transaction: statement deadline, row security context, then the work. */
    async function transact<TResult>(work: (tx: PgDatabaseLike) => Promise<TResult>, options?: TransactionOptions): Promise<TResult> {
      const transactionOptions: PgTransactionConfig = {}
      if (options?.isolationLevel !== undefined) transactionOptions.isolationLevel = options.isolationLevel
      if (options?.accessMode !== undefined) transactionOptions.accessMode = options.accessMode
      // An aborted or expired io never opens a transaction. In flight the database enforces the deadline (statement_timeout);
      // node-postgres has no cheap way to cancel a running statement on a signal, so an abort is honoured at the next call.
      assertTransactionIoActive(options?.io)
      const timeoutMs = statementTimeoutMs(effectiveTransactionTimeoutMs(validateTransactionTimeout(options?.timeoutMs), options?.io))
      let callbackCompleted = false
      try {
        return await args.db.transaction(async (tx) => {
          // SET cannot take bind parameters; the value is a validated integer.
          if (timeoutMs !== undefined) await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${timeoutMs}`))
          await args.rowSecurity?.apply(tx)
          let result: TResult
          try {
            result = await work(tx)
            // Last write before COMMIT, so a chain's head lock is held for the link alone.
            await flushAuditLinks(tx, "postgresql")
          } finally {
            discardAuditLinks(tx)
          }
          callbackCompleted = true
          return result
        }, transactionOptions)
      } catch (error) {
        throw classifyTransactionFailure(error, "postgresql", callbackCompleted)
      }
    }
    const provider: InteractiveTransactionProvider = {
      dialect: "postgresql",
      capabilities: (inTransaction ? capabilities : rootCapabilities) as PersistenceCapabilities & { interactiveTransactions: true },
      repository,

      async runInTransaction<TResult>(
        work: (scoped: InteractiveTransactionProvider) => Promise<TResult>,
        options?: TransactionOptions,
      ): Promise<TResult> {
        if (inTransaction) {
          throw new ConfigurationError("Nested PostgreSQL transactions are not supported by this adapter, because a nested operation joins its parent. Fix: run the work inside the parent operation, or use atomicity.savepoints for a partial rollback.")
        }
        return transact((tx) => work(createScopedProvider(tx, true)), options)
      },
    }
    if (inTransaction) {
      // Only a provider inside a transaction can hold a savepoint; the root provider has no `runInSavepoint`.
      const savepoint = provider as InteractiveTransactionProvider & { runInSavepoint?: SavepointProvider["runInSavepoint"] }
      savepoint.runInSavepoint = (work, options) => runDrizzleSavepoint(txDb, "postgresql", () => work(createScopedProvider(txDb, true)), options?.io)
    }
    if (!inTransaction) {
      const semantic = provider as InteractiveTransactionProvider & { executeSemanticAtomicBatch?: SemanticAtomicBatchProvider["executeSemanticAtomicBatch"] }
      // `io` rides in TransactionOptions: an expired or aborted io never opens the transaction, and the deadline sets its statement_timeout.
      semantic.executeSemanticAtomicBatch = async (items: readonly AtomicBatchCommand[], io?: IoContext) => {
        const commands = await sealSemanticCommands(validateSemanticCommands(items), {
          encryption: args.fieldEncryption,
          entityFor: (ref) => args.registry.get(ref.name, ref.namespace)?.entity,
          findStored: (entity, id) => provider.repository<Record<string, unknown>>(storageViewOf(entity) as never).findById(id as string),
        })
        return provider.runInTransaction((scoped) => applySemanticCommands(commands, createPgSemanticDialect({
          resolve: (name, namespace) => args.registry.get(name, namespace),
          ...(args.constraintMap !== undefined ? { constraintMap: args.constraintMap } : {}),
          tables: args,
          session: getDrizzleSession(scoped),
          persistence: scoped,
        }), "postgresql"), io === undefined ? undefined : { io })
      }
    }
    pgSessions.register(provider, session)
    pgRawDatabases.register(provider, { db: txDb, inTransaction })
    return explainMissingDomain(provider, "postgres")
  }

  return createScopedProvider(args.db, false)
}
