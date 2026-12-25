import type { OutboxSealer } from "@xonava/core/events"
import type { AuditInlineTables } from "../drizzle-shared/auditInline"
import { lockMySqlHoldPlacement } from "./drizzleLegalHoldStore"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { sql } from "drizzle-orm"
import { mysqlHoldTables } from "../drizzle-shared/holdGuard"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { AuditSealer, OutboxRecord } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { TagGenerationStore } from "../cache/dbTagGenerationStore"
import { rethrowMySqlWriteError } from "../drizzle-shared/errors"
import type { SemanticBatchDialect } from "../drizzle-shared/semanticBatch"
import { DrizzleMySqlAuditSink } from "./drizzleAuditSink"
import { DrizzleMySqlIdempotencyStore } from "./drizzleIdempotencyStore"
import { DrizzleMySqlOutboxSink } from "./drizzleOutboxSink"
import type { MySqlEntityMapping } from "./drizzlePersistenceProvider"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { getMySqlAffectedRows } from "./mysqlUtils"

/** The tables and stores a semantic batch writes besides the entity tables. Each is needed only by the command kind that uses it. */
export interface MySqlSemanticBatchTables {
  readonly auditTable?: AnyMySqlTable
  /** Seals audit records for the tamper-evident chain (opt-in; see docs/spec/audit-chain.md). */
  readonly auditSealer?: AuditSealer
  /** Links the audit record of an `audit.link: "transaction"` operation in the batch's transaction. Needs `auditSealer`. */
  readonly auditInline?: AuditInlineTables
  readonly outboxTable?: AnyMySqlTable
  readonly mapOutboxRecord?: (record: OutboxRecord) => Record<string, unknown>
  /** Seals the outbox rows of the batch (opt-in). */
  readonly outboxSealer?: OutboxSealer
  readonly idempotencyTable?: AnyMySqlTable
  /** A `MySqlTagGenerationStore`: its `joinTransaction` runs the advance on the batch's own transaction. */
  readonly tagGenerationStore?: { joinTransaction(persistence: PersistenceProvider): TagGenerationStore }
}

const required = (what: string, command: string): never => {
  throw new ConfigurationError(`MySQL semantic atomic batches require ${what} for ${command} commands.`)
}

/**
 * The MySQL half of a semantic batch. It runs on the session of one interactive transaction, so every write, audit row,
 * outbox row, idempotency receipt and generation advance commits or rolls back together; audit, outbox, idempotency and
 * cache generation reuse the sinks and stores the standard pipeline already uses.
 */
export function createMySqlSemanticDialect(args: {
  resolve: (name: string, namespace?: string) => MySqlEntityMapping | undefined
  constraintMap?: Readonly<Record<string, string>>
  tables: MySqlSemanticBatchTables
  session: MySqlDatabaseLike
  persistence: PersistenceProvider
}): SemanticBatchDialect<AnyMySqlTable> {
  const { session, tables } = args
  return {
    predicates: "mysql",
    holds: { tables: (table) => mysqlHoldTables(getTableConfig(table as never).schema), asText: (column) => sql`CAST(${column} AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_bin` },
    lockHoldPlacement: (table) => lockMySqlHoldPlacement(session as never, table),
    resolve(entity) {
      const mapping = args.resolve(entity.name, entity.namespace)
      if (mapping === undefined) return undefined
      if (mapping.entity === undefined) throw new ConfigurationError(`Entity "${entity.name}" was registered without its descriptor, which semantic atomic batches need.`)
      return { table: mapping.table, columnMap: mapping.columnMap, entity: mapping.entity, ...(mapping.memberships ? { memberships: mapping.memberships } : {}) }
    },
    async write(plan) {
      try {
        if (plan.kind === "insert") {
          const insert = session.insert(plan.table).values(plan.values as never)
          // Only a duplicate key is ignored (unlike INSERT IGNORE, which also truncates over-long values).
          if (plan.ifAbsent === true) return getMySqlAffectedRows(await insert.onDuplicateKeyUpdate({ set: { id: sql`id` } as never }))
          await insert
          return 1
        }
        if (plan.kind === "check") return (await session.select({ key: plan.key as never }).from(plan.table as never).where(plan.where).for("share")).length
        if (plan.kind === "update") return getMySqlAffectedRows(await session.update(plan.table).set(plan.values as never).where(plan.where))
        return getMySqlAffectedRows(await session.delete(plan.table).where(plan.where))
      } catch (error) {
        return rethrowMySqlWriteError(error, args.constraintMap)
      }
    },
    async audit(record) {
      await new DrizzleMySqlAuditSink(session, tables.auditTable ?? required("auditTable", "audit"), tables.auditSealer, tables.auditInline).write(record)
    },
    async outbox(record) {
      if (tables.outboxTable === undefined || tables.mapOutboxRecord === undefined) required("outboxTable and mapOutboxRecord", "outbox")
      await new DrizzleMySqlOutboxSink(session, tables.outboxTable!, tables.mapOutboxRecord!, tables.outboxSealer).append(record)
    },
    async idempotencyCommit(commit) {
      await new DrizzleMySqlIdempotencyStore(session, tables.idempotencyTable ?? required("idempotencyTable", "idempotencyCommit")).markCommittedInTransaction(commit, args.persistence)
    },
    async cacheGeneration(tag) {
      const store = tables.tagGenerationStore ?? required("tagGenerationStore", "cacheGeneration")
      await store.joinTransaction(args.persistence).advanceTagGeneration(tag)
    },
  }
}
