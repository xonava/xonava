import type { OutboxSealer } from "@xonava/core/events"
import { getTableConfig } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import { pgHoldTables } from "../drizzle-shared/holdGuard"
import { lockPgHoldPlacement } from "./drizzleLegalHoldStore"
import { getTableColumns, type AnyColumn } from "drizzle-orm"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import type { AuditSealer, OutboxRecord } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { DbTagGenerationStore } from "../cache/dbTagGenerationStore"
import type { SemanticBatchDialect } from "../drizzle-shared/semanticBatch"
import { DrizzleAuditSink } from "./drizzleAuditSink"
import type { AuditInlineTables } from "../drizzle-shared/auditInline"
import { pgRawDatabases } from "./pgSessions"
import { DrizzlePgIdempotencyStore } from "./drizzleIdempotencyStore"
import { DrizzleOutboxSink } from "./drizzleOutboxSink"
import { rethrowConstraintError, type DrizzleSessionLike } from "./drizzleRepository"
import type { EntityMapping } from "./drizzlePersistenceProvider"
import { getAffectedRows } from "./pgUtils"

/** The tables a semantic batch writes besides the entity tables. Each is needed only by the command kind that uses it. */
export interface PgSemanticBatchTables {
  auditTable?: AnyPgTable
  /** Seals audit records for the tamper-evident chain (opt-in; see docs/spec/audit-chain.md). */
  auditSealer?: AuditSealer
  /** Links the audit record of an `audit.link: "transaction"` operation in the batch's transaction. Needs `auditSealer`. */
  auditInline?: AuditInlineTables
  outboxTable?: AnyPgTable
  mapOutboxRecord?: (record: OutboxRecord) => Record<string, unknown>
  /** Seals the outbox rows of the batch (opt-in). */
  outboxSealer?: OutboxSealer
  idempotencyTable?: AnyPgTable
  /** Shared tag-generation table (`tag`, `generation`). */
  tagGenerationTable?: AnyPgTable
}

const required = (what: string, command: string): never => {
  throw new ConfigurationError(`PostgreSQL semantic atomic batches require ${what} for ${command} commands.`)
}

/**
 * The PostgreSQL half of a semantic batch. It runs on the session of one interactive transaction, so every write,
 * audit row, outbox row, idempotency receipt and generation advance commits or rolls back together; audit, outbox,
 * idempotency and cache generation reuse the sinks and stores the standard pipeline already uses.
 */
export function createPgSemanticDialect(args: {
  resolve: (name: string, namespace?: string) => EntityMapping | undefined
  constraintMap?: Record<string, string>
  tables: PgSemanticBatchTables
  session: DrizzleSessionLike
  persistence: PersistenceProvider
}): SemanticBatchDialect<AnyPgTable> {
  const { session, tables } = args
  const constraintMap = args.constraintMap ?? {}
  return {
    predicates: "postgres",
    holds: { tables: (table) => pgHoldTables(getTableConfig(table as never).schema), asText: (column) => sql`CAST(${column} AS text)` },
    lockHoldPlacement: (table) => lockPgHoldPlacement(session as never, table),
    resolve(entity) {
      const mapping = args.resolve(entity.name, entity.namespace)
      if (mapping === undefined) return undefined
      if (mapping.entity === undefined) throw new ConfigurationError(`Entity "${entity.name}" was registered without its descriptor, which semantic atomic batches need.`)
      return { table: mapping.table, columnMap: mapping.columnMap, entity: mapping.entity, ...(mapping.memberships ? { memberships: mapping.memberships } : {}) }
    },
    async write(plan) {
      try {
        if (plan.kind === "insert") {
          const insert = session.insert(plan.table).values(plan.values)
          if (plan.ifAbsent === true) return getAffectedRows(await insert.onConflictDoNothing())
          await insert
          return 1
        }
        if (plan.kind === "check") return (await session.select({ key: plan.key }).from(plan.table).where(plan.where).for!("share")).length
        if (plan.kind === "update") return getAffectedRows(await session.update(plan.table).set(plan.values).where(plan.where))
        return getAffectedRows(await session.delete(plan.table).where(plan.where))
      } catch (error) {
        return rethrowConstraintError(error, constraintMap)
      }
    },
    async audit(record) {
      const raw = pgRawDatabases.resolve(args.persistence)
      await new DrizzleAuditSink(session, tables.auditTable ?? required("auditTable", "audit"), tables.auditSealer, tables.auditInline, raw.inTransaction ? raw.db : undefined).write(record)
    },
    async outbox(record) {
      if (tables.outboxTable === undefined || tables.mapOutboxRecord === undefined) required("outboxTable and mapOutboxRecord", "outbox")
      await new DrizzleOutboxSink(session, tables.outboxTable!, tables.mapOutboxRecord!, tables.outboxSealer).append(record)
    },
    async idempotencyCommit(commit) {
      await new DrizzlePgIdempotencyStore(session, tables.idempotencyTable ?? required("idempotencyTable", "idempotencyCommit")).markCommittedInTransaction(commit, args.persistence)
    },
    async cacheGeneration(tag) {
      const table = tables.tagGenerationTable ?? required("tagGenerationTable", "cacheGeneration")
      const columns = getTableColumns(table) as Record<string, AnyColumn | undefined>
      if (!columns.tag || !columns.generation) throw new ConfigurationError("tagGenerationTable must expose tag and generation columns")
      await new DbTagGenerationStore(session as never, table).advanceTagGeneration(tag)
    },
  }
}
