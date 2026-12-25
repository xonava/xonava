import { D1_HOLD_TABLES } from "../drizzle-shared/holdGuard"
import { sql, type SQL } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import type { RunnableQuery } from "drizzle-orm/runnable-query"
import { ConfigurationError } from "@xonava/core/domain"
import type { AtomicBatchCommand, AtomicBatchCommandResult, AtomicBatchEntityRef, AtomicBatchItem, AtomicBatchItemResult } from "@xonava/core/persistence"
import { checkedSemanticMapping, planSemanticWrite, type SemanticEntityMapping } from "../drizzle-shared/semanticBatch"
import type { DrizzleD1Adapter } from "./d1Session"
import { assertD1ParameterLimit } from "./d1StatementParams"

/**
 * A planned D1 statement. `expectedAffectedRows` is how a conditional write keeps the batch atomic: D1's `batch()` cannot
 * stop part-way on an affected-row count, so the provider appends a guard insert whose CHECK constraint compares the
 * previous statement's `changes()` with this number. A mismatch fails that insert, and D1 rolls the whole batch back.
 */
export interface D1SemanticStatement {
  readonly kind: "statement"
  readonly statement: RunnableQuery<unknown, "sqlite">
  readonly expectedAffectedRows?: number
  /** The statement is itself a mutation-assertion guard (a check command). */
  readonly isAssertion?: true
}

type TableMapping = SemanticEntityMapping<AnySQLiteTable>

/**
 * Translates a validated semantic command list to the items the D1 batch executor already runs for audit, outbox,
 * idempotency and cache generation. An update or delete always expects exactly one affected row, so it needs the
 * mutation-assertion guard; without it nothing is executed (the failure is a ConfigurationError before any I/O).
 */
export function toD1SemanticItems(
  commands: readonly AtomicBatchCommand[],
  adapter: DrizzleD1Adapter,
  resolve: (entity: AtomicBatchEntityRef) => TableMapping | undefined,
  /** Builds a mutation-assertion guard expecting one row, or undefined without a mutationAssertionTable. */
  assertOneRow: ((actual: SQL<unknown>) => RunnableQuery<unknown, "sqlite">) | undefined,
): AtomicBatchItem<D1SemanticStatement>[] {
  return commands.map((command): AtomicBatchItem<D1SemanticStatement> => {
    switch (command.kind) {
      case "audit": return { kind: "audit", record: command.record }
      case "outbox": return { kind: "outbox", record: command.record }
      case "idempotencyCommit": return { kind: "idempotency", commit: command.commit }
      case "cacheGeneration": return { kind: "cache-generation", tag: command.tag }
      default: {
        const mapping = checkedSemanticMapping(command.entity, resolve(command.entity))
        if (command.kind !== "insert" && assertOneRow === undefined) {
          throw new ConfigurationError("D1 semantic atomic batches require mutationAssertionTable for update, delete and check commands: it is what rolls the whole batch back when a condition matches no row.")
        }
        const plan = planSemanticWrite(command, mapping, "sqlite", { tables: () => D1_HOLD_TABLES, asText: (column) => sql`CAST(${column} AS TEXT)` })
        if (plan.kind === "insert") {
          const insert = adapter.raw.insert(plan.table).values(plan.values)
          return { kind: "command", command: { kind: "statement", statement: (plan.ifAbsent === true ? insert.onConflictDoNothing() : insert) as RunnableQuery<unknown, "sqlite"> } }
        }
        if (plan.kind === "check") {
          assertD1ParameterLimit("A check command", plan.where, 8)
          return { kind: "command", command: { kind: "statement", statement: assertOneRow!(sql`(select count(*) from ${plan.table} where ${plan.where})`), isAssertion: true } }
        }
        const statement = plan.kind === "update"
          ? adapter.raw.update(plan.table).set(plan.values).where(plan.where)
          : adapter.raw.delete(plan.table).where(plan.where)
        return { kind: "command", command: { kind: "statement", statement: statement as RunnableQuery<unknown, "sqlite">, expectedAffectedRows: 1 } }
      }
    }
  })
}

/**
 * Positional semantic results for the item results of an executed batch. A write that returned has affected exactly one
 * row (the guard would have failed the batch otherwise); an idempotent outbox replay reports `replayed: true`.
 */
export function toD1SemanticResults(commands: readonly AtomicBatchCommand[], itemResults: readonly AtomicBatchItemResult[]): AtomicBatchCommandResult[] {
  if (itemResults.length !== commands.length) throw new ConfigurationError(`D1 returned ${itemResults.length} results for ${commands.length} semantic commands, so the results cannot be matched to their commands. Fix: pass a D1 binding whose batch() returns one result per statement; this is a driver or binding defect.`)
  return commands.map((command, index) => {
    const raw: unknown = itemResults[index]!.result
    const replayed = typeof raw === "object" && raw !== null && (raw as { replayed?: unknown }).replayed === true
    switch (command.kind) {
      case "insert":
      case "update":
      case "delete": return { kind: command.kind, result: replayed ? { affectedRows: 0, replayed: true } : { affectedRows: 1 } }
      case "check": return { kind: command.kind, result: replayed ? { affectedRows: 0, replayed: true } : { affectedRows: 0 } }
      default: return { kind: command.kind, result: replayed ? { applied: false, replayed: true } : { applied: true } }
    }
  })
}
