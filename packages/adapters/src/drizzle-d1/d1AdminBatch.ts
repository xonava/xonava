import { D1_MAX_BOUND_PARAMETERS } from "./d1StatementParams"
import { and, asc, getTableColumns, inArray, lt, sql, type AnyColumn, type SQL } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { uuidv7 } from "uuidv7"
import type { AdminBatchPlan, AdminJobBatchPlans, AdminOutboxBatchPlans, AdminWorkflowBatchPlans } from "@xonava/core/admin"
import { pruneCountOf, type PruneCount } from "@xonava/core/operation"
import { ConfigurationError, ConflictError, Predicate, type PredicateNode } from "@xonava/core/domain"
import { requeueOutboxDelivery, type OutboxDeliveryKey, type OutboxDeliveryRecord } from "@xonava/core/events"
import { REQUEUEABLE_JOB_STATUSES, TERMINAL_JOB_STATUSES, requesterJobScope, requesterTenantId, type JobRequester, type StoredJob } from "@xonava/core/execution"
import { deleteCommand, insertCommand, normalizeAtomicBatchEntity, updateCommand, type AtomicBatchCommand, type AtomicBatchEntityRef } from "@xonava/core/persistence"
import { WORKFLOW_MIGRATABLE_STATUSES, WorkflowStateError, assertIssuedWorkflowMigrationPlan, retryWorkflowCompensation } from "@xonava/core/workflow"
import { D1_HOLD_TABLES, notHeld, tenantNotHeld } from "../drizzle-shared/holdGuard"
import { deliveryPruneCutoff } from "../drizzle-shared/fencedDeliveryStateMachine"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import type { D1AtomicDatabase } from "./d1AtomicRecordBackend"
import { d1ColumnInputValue } from "./d1Utils"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import type { DrizzleSessionLike } from "./drizzleRepository"

const DEFAULT_MAX_BATCH_ITEMS = 100

/**
 * Operator actions on D1: each change of the operations CLI (`@xonava/core/admin`) as semantic atomic-batch commands, so the store
 * write and the action's audit record commit in one D1 batch, or neither does. D1 has no interactive transactions, so the stores
 * cannot join the operation's transaction (as the PostgreSQL and MySQL stores do); instead each planner reads the row an action
 * changes and returns compare-and-set commands pinned to what it read. A command whose row has moved on matches no row, the
 * mutation-assertion guard of the batch fails its CHECK, D1 rolls everything back (audit record included), and the runner plans the
 * action again from the new state.
 *
 * The commands name entities of the namespace {@link D1_ADMIN_NAMESPACE}, which the planners register in the Drizzle entity registry
 * the persistence provider is built with (the provider also needs `auditTable` and `mutationAssertionTable`). The commands are
 * constrained by the authorization plan like any other semantic command: the plan's `writableFields` must include
 * {@link D1_ADMIN_WRITABLE_FIELDS}.
 */
export const D1_ADMIN_NAMESPACE = "xonava.admin"

/** The framework columns the operator actions write. An authorization plan for an operator action on D1 must list them as writable. */
export const D1_ADMIN_WRITABLE_FIELDS: ReadonlySet<string> = Object.freeze(new Set([
  // jobs (retry, cancel)
  "status", "attempts", "nextAttemptAt", "startedAt", "completedAt", "resultPayload", "leaseOwner", "claimToken", "leaseExpiresAt", "lastError",
  // job executions (the history row of a cancellation)
  "id", "jobId", "attempt", "workerId", "errorMessage", "finishedAt",
  // workflows (reopen compensation)
  "outcome", "stepAttempt", "wakeAtMs", "leaseExpiresAtMs", "updatedAtMs",
  // workflows (migrate to a newer definition version)
  "workflowVersion", "variables",
  // outbox delivery records
  "record",
])) as ReadonlySet<string>

/** Each delete or update costs a statement and its guard; the audit record costs one. */
/** The delivery records an outbox prune selects (`?` state, `?` cutoff; none while any tenant has a hold). The prune and its dry-run count both use it. */
const PUBLISHED_EXPIRED = `json_extract(record, '$.state') = ? AND json_extract(record, '$.publishedAt') < ? AND ${notHeld(D1_HOLD_TABLES, "any", false)}`

function pruneRowBudget(maxBatchItems: number | undefined): number {
  const budget = Math.floor(((maxBatchItems ?? DEFAULT_MAX_BATCH_ITEMS) - 1) / 2)
  if (budget < 1) throw new ConfigurationError("D1 operator prune needs a batch of at least 3 statements (maxBatchItems)")
  return budget
}

function register(registry: DrizzleEntityRegistry, name: string, table: AnySQLiteTable, columnMap: DrizzleColumnMap, key: { primaryKey: string; versionField?: string }): AtomicBatchEntityRef {
  const fields = Object.keys(columnMap)
  const descriptor = {
    name, namespace: D1_ADMIN_NAMESPACE, primaryKey: key.primaryKey, ...(key.versionField === undefined ? {} : { versionField: key.versionField }),
    fields: Object.fromEntries(fields.map((field) => [field, { type: "string" as const, nullable: true }])),
  }
  registry.register(descriptor as never, table, columnMap, D1_ADMIN_NAMESPACE)
  return normalizeAtomicBatchEntity({ name, namespace: D1_ADMIN_NAMESPACE, primaryKey: key.primaryKey, ...(key.versionField === undefined ? {} : { versionField: key.versionField }), fields })
}

const NOT_APPLIED = Object.freeze({ applied: false, reason: "INVALID_STATE" as const })
const noCommands = <T>(result: T): AdminBatchPlan<T> => ({ commands: [], result })

// ---------------------------------------------------------------------------------------------------------------- jobs

export interface D1JobAdminBatchConfig {
  /** The registry of the persistence provider the operation runs on: the planners register their entities there. */
  readonly registry: DrizzleEntityRegistry
  /** Reads the candidates of a prune. */
  readonly db: DrizzleSessionLike
  readonly jobsTable: AnySQLiteTable
  readonly executionsTable: AnySQLiteTable
  readonly columnMap: { readonly jobs: DrizzleColumnMap; readonly executions: DrizzleColumnMap }
  /** The provider's `limits.maxBatchItems` (default 100): it bounds how many rows one prune changes. */
  readonly maxBatchItems?: number
}

/** The scope conditions of a requester, as the job store applies them to every requester call. */
function requesterConditions(requester: JobRequester): PredicateNode[] {
  const conditions: PredicateNode[] = [Predicate.eq("scope", requesterJobScope(requester))]
  const tenantId = requesterTenantId(requester)
  if (tenantId !== null) conditions.push(Predicate.eq("tenantId", tenantId))
  return conditions
}

/** Pins a nullable column to the value the planner read. */
const pinned = (field: string, value: string | null): PredicateNode => (value === null ? Predicate.isNull(field) : Predicate.eq(field, value))

/**
 * Plans the operator actions on jobs. Retry is the store's compare-and-set (a `failed` or `dead_letter` job, in scope, goes back to
 * `pending` with its attempts reset). Cancel is the store's cancellation, with its execution-history row in the same batch: both
 * commands pin the status, attempt and claim the planner read, so a worker that claimed or finished the job in between is never
 * cancelled without the operator's `force` having been decided against the job as it now is.
 */
export function createD1JobAdminBatch(config: D1JobAdminBatchConfig): AdminJobBatchPlans {
  const jobs = register(config.registry, "jobs", config.jobsTable, config.columnMap.jobs, { primaryKey: "id" })
  const executions = register(config.registry, "jobExecutions", config.executionsTable, config.columnMap.executions, { primaryKey: "id" })
  const column = (field: string): AnyColumn => {
    const found = config.columnMap.jobs[field]
    if (!found) throw new ConfigurationError(`Job column map has no '${field}' column, so the operator job action cannot read or write it. Fix: map '${field}' to a column of the jobs table in the job column map.`)
    return found
  }
  const value = (field: string, input: unknown) => d1ColumnInputValue(column(field), input)
  const executionValue = (field: string, input: unknown) => d1ColumnInputValue(config.columnMap.executions[field]!, input)
  const terminal = [...TERMINAL_JOB_STATUSES]
  /** The jobs a prune selects: terminal, completed before the cutoff and kept by no legal hold. The prune and its dry-run count both use it. */
  const expired = (cutoff: Date): SQL | undefined => and(inArray(column("status"), terminal), lt(column("completedAt"), d1ColumnInputValue(column("completedAt"), cutoff) as never), tenantNotHeld(D1_HOLD_TABLES, config.columnMap.jobs.tenantId, false))

  return {
    async requeue({ job, requester, now }) {
      if (!REQUEUEABLE_JOB_STATUSES.includes(job.status)) return noCommands(NOT_APPLIED)
      return {
        result: { applied: true },
        commands: [updateCommand({
          entity: jobs, id: job.id,
          values: { status: "pending", attempts: 0, nextAttemptAt: value("nextAttemptAt", now), startedAt: null, completedAt: null, resultPayload: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null },
          condition: Predicate.and(Predicate.eq("status", job.status), ...requesterConditions(requester)),
        })],
      }
    },

    async cancel({ job, requester, now, reason }) {
      if (terminal.includes(job.status)) return noCommands(NOT_APPLIED)
      const history: AtomicBatchCommand = insertCommand({
        entity: executions,
        values: {
          id: uuidv7(), jobId: job.id, attempt: job.currentAttempt, workerId: "cancellation", status: "cancelled", errorMessage: reason ?? null,
          startedAt: executionValue("startedAt", now), finishedAt: executionValue("finishedAt", now),
        },
      })
      return {
        result: { applied: true },
        commands: [
          updateCommand({
            entity: jobs, id: job.id,
            values: { status: "cancelled", completedAt: value("completedAt", now), lastError: reason ?? null, leaseOwner: null, claimToken: null, leaseExpiresAt: null },
            condition: Predicate.and(Predicate.eq("status", job.status), Predicate.eq("attempts", job.currentAttempt), pinned("leaseOwner", job.leaseOwner), pinned("claimToken", job.claimToken), ...requesterConditions(requester)),
          }),
          history,
        ],
      }
    },

    /** Dry run: how many jobs `prune` would select now (the same condition and cutoff), at most `cap`; reads only, plans no batch. */
    async countPrunable({ completedTtlMs, cap, now }) {
      const id = column("id")
      const bounded = sql`${id} IN (SELECT ${id} FROM ${config.jobsTable} WHERE ${expired(new Date(now.getTime() - completedTtlMs))} LIMIT ${cap})`
      const [row] = await config.db.select({ n: sql<number>`count(*)` } as never).from(config.jobsTable).where(bounded as never).limit(1) as Array<{ n: unknown }>
      return pruneCountOf(Number(row?.n), cap)
    },

    /**
     * Deletes the finished jobs older than the window, oldest id first, with the execution history of each: the candidates are read
     * first (bounded by the limit and by what one batch holds), then each is deleted by id with the window as its condition, so a
     * job that changed meanwhile (requeued, say) matches no row and aborts the batch instead of being deleted.
     */
    async prune({ completedTtlMs, limit, now }) {
      const budget = pruneRowBudget(config.maxBatchItems)
      // The history lookup binds the selected ids and its limit in one statement.
      const wanted = Math.min(limit, budget, D1_MAX_BOUND_PARAMETERS - 1)
      const id = column("id"), status = column("status"), completedAt = column("completedAt")
      const cutoff = new Date(now.getTime() - completedTtlMs)
      const selected = (await config.db.select({ id } as never).from(config.jobsTable)
        .where(expired(cutoff))
        // In the order of the `(status, completed_at)` index, as `DrizzleD1JobStore.prune`: the read stops after `limit` rows.
        .orderBy(sql`${status}, ${completedAt}, ${id}`).limit(wanted).offset(0) as Array<{ id: string }>).map((row) => row.id)
      if (selected.length === 0) return { commands: [], result: { deleted: 0, drained: true } }
      const execJobId = config.columnMap.executions.jobId!, execId = config.columnMap.executions.id!
      const history = new Map<string, string[]>()
      for (const row of await config.db.select({ id: execId, jobId: execJobId } as never).from(config.executionsTable).where(inArray(execJobId, selected)).orderBy(asc(execId)).limit(budget * 2).offset(0) as Array<{ id: string; jobId: string }>) {
        history.set(row.jobId, [...(history.get(row.jobId) ?? []), row.id])
      }
      const commands: AtomicBatchCommand[] = []
      let spent = 0
      let deleted = 0
      let complete = true
      for (const jobId of selected) {
        const own = history.get(jobId) ?? []
        // A job whose history does not fit waits for the next run (the first job always goes, its remaining history is left to the store's orphan sweep).
        if (deleted > 0 && spent + 1 + own.length > budget) { complete = false; break }
        commands.push(deleteCommand({ entity: jobs, id: jobId, condition: Predicate.and(Predicate.in("status", terminal), Predicate.lt("completedAt", d1ColumnInputValue(completedAt, cutoff) as never)) }))
        for (const executionId of own.slice(0, Math.max(0, budget - spent - 1))) commands.push(deleteCommand({ entity: executions, id: executionId, condition: Predicate.eq("jobId", jobId) }))
        spent += 1 + Math.min(own.length, Math.max(0, budget - spent - 1))
        deleted += 1
      }
      return { commands, result: { deleted, drained: complete && selected.length < wanted } }
    },
  }
}

// ----------------------------------------------------------------------------------------------------------- workflows

export interface D1WorkflowAdminBatchConfig {
  readonly registry: DrizzleEntityRegistry
  /** The `workflows` table of `createD1FrameworkSchema()`. */
  readonly workflowsTable: AnySQLiteTable
}

/**
 * Plans reopening the compensation of a `compensation_failed` workflow: the state the pure state machine computes, written with a
 * compare-and-set on the revision the instance was read at (the adapter increments it). A worker that claimed or changed the
 * instance meanwhile moved the revision, so the write matches no row.
 */
export function createD1WorkflowAdminBatch(config: D1WorkflowAdminBatchConfig): AdminWorkflowBatchPlans {
  const workflows = register(config.registry, "workflows", config.workflowsTable, getTableColumns(config.workflowsTable) as DrizzleColumnMap, { primaryKey: "id", versionField: "revision" })
  return {
    async reopenCompensation({ instance, now }) {
      let next
      try { next = retryWorkflowCompensation(instance, now) } catch (error) {
        if (error instanceof WorkflowStateError) return noCommands(false)
        throw error
      }
      return {
        result: true,
        commands: [updateCommand({
          entity: workflows, id: instance.id, expectedVersion: instance.revision,
          values: { status: next.status, outcome: next.outcome, stepAttempt: next.stepAttempt, wakeAtMs: next.wakeAt === null ? null : next.wakeAt.getTime(), leaseOwner: null, claimToken: null, leaseExpiresAtMs: null, updatedAtMs: now.getTime() },
          condition: Predicate.eq("status", "compensation_failed"),
        })],
      }
    },
    /**
     * Plans the compare-and-set of a core-issued migration plan: the version, type and status the instance was read at (the adapter pins the
     * revision), written only while no lease is live at the time of planning. A worker that claims the instance afterwards moves the revision, so
     * the write matches no row and the batch rolls back with the audit record.
     */
    async migrateVersion({ instance, plan, now }) {
      assertIssuedWorkflowMigrationPlan(plan)
      const leaseLive = instance.leaseOwner !== null && instance.leaseExpiresAt !== null && instance.leaseExpiresAt.getTime() > now.getTime()
      if (leaseLive || instance.id !== plan.instanceId || instance.revision !== plan.expectedRevision || instance.workflowVersion !== plan.fromVersion || instance.workflowType !== plan.workflowType || !WORKFLOW_MIGRATABLE_STATUSES.includes(instance.status)) return noCommands(false)
      return {
        result: true,
        commands: [updateCommand({
          entity: workflows, id: instance.id, expectedVersion: instance.revision,
          values: { workflowVersion: plan.toVersion, variables: JSON.stringify(plan.variables), leaseOwner: null, claimToken: null, leaseExpiresAtMs: null, updatedAtMs: now.getTime() },
          condition: Predicate.and(Predicate.eq("workflowVersion", plan.fromVersion), Predicate.eq("workflowType", plan.workflowType), Predicate.in("status", [...WORKFLOW_MIGRATABLE_STATUSES])),
        })],
      }
    },
  }
}

// -------------------------------------------------------------------------------------------------------------- outbox

export interface D1OutboxAdminBatchConfig {
  readonly registry: DrizzleEntityRegistry
  /** The database of the delivery record backend; it reads each record with its revision. */
  readonly database: D1AtomicDatabase
  /** The `outboxDeliveryRecords` table of `createD1FrameworkSchema()`, the table the delivery record backend uses. */
  readonly recordsTable: AnySQLiteTable
  /** The backend's table name. */
  readonly tableName: string
  /** The backend's key encoding. Defaults to `<scopeId>:<messageId>`, the one the tests and the guide use. */
  readonly encodeKey?: (key: OutboxDeliveryKey) => string
  readonly maxBatchItems?: number
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/

/**
 * Plans the operator actions on outbox deliveries. A delivery record is JSON with a revision: each change is the pure transition of the
 * record the planner read, written with a compare-and-set on that revision, so a claim, a failure or a publication in between makes the
 * write match no row.
 */
export function createD1OutboxAdminBatch(config: D1OutboxAdminBatchConfig): AdminOutboxBatchPlans {
  if (!IDENTIFIER.test(config.tableName)) throw new ConfigurationError("Unsafe outbox delivery record table name: it is interpolated into SQL, so it must be a plain identifier. Fix: use a lowercase table name of letters, digits and underscores that does not start with a digit.")
  const table = config.tableName
  const encodeKey = config.encodeKey ?? ((key: OutboxDeliveryKey) => `${key.scopeId}:${key.messageId}`)
  const records = register(config.registry, "outboxDeliveryRecords", config.recordsTable, getTableColumns(config.recordsTable) as DrizzleColumnMap, { primaryKey: "recordKey", versionField: "revision" })
  return {
    async requeue({ key }) {
      const recordKey = encodeKey(key)
      const row = await config.database.prepare(`SELECT record, revision FROM ${table} WHERE record_key = ?`).bind(recordKey).first<{ record: string; revision: number }>()
      if (!row) return noCommands(false)
      let next: OutboxDeliveryRecord
      try { next = requeueOutboxDelivery(JSON.parse(row.record) as OutboxDeliveryRecord) } catch (error) {
        if (error instanceof ConflictError) return noCommands(false)
        throw error
      }
      return { result: true, commands: [updateCommand({ entity: records, id: recordKey, expectedVersion: row.revision, values: { record: JSON.stringify(next) } })] }
    },

    /** Dry run: how many delivery records `prune` would select now (the same condition and cutoff), at most `cap`; reads only, plans no batch. */
    async countPrunable({ publishedTtlMs, cap, now }) {
      const statement = config.database.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${table} WHERE ${PUBLISHED_EXPIRED} LIMIT ?)`).bind("published", deliveryPruneCutoff(now, publishedTtlMs), cap)
      if (typeof statement.all !== "function") throw new ConfigurationError("This D1 statement cannot list rows, so the operator dry run cannot count the delivery records a prune would delete. Fix: pass a D1 database binding whose prepared statements support all() (the Cloudflare binding does).")
      return pruneCountOf(Number(((await statement.all<{ n: number }>()).results ?? [])[0]?.n), cap)
    },

    /** Deletes published delivery records older than the window, each pinned to the revision it was read at. */
    async prune({ publishedTtlMs, limit, now }) {
      const wanted = Math.min(limit, pruneRowBudget(config.maxBatchItems))
      const statement = config.database.prepare(`SELECT record_key, revision FROM ${table} WHERE ${PUBLISHED_EXPIRED} ORDER BY json_extract(record, '$.publishedAt'), record_key LIMIT ?`)
        .bind("published", deliveryPruneCutoff(now, publishedTtlMs), wanted)
      if (typeof statement.all !== "function") throw new ConfigurationError("This D1 statement cannot list rows, so the operator prune cannot select the delivery records to delete. Fix: pass a D1 database binding whose prepared statements support all() (the Cloudflare D1 binding or an equivalent).")
      const rows = (await statement.all<{ record_key: string; revision: number }>()).results ?? []
      return {
        result: { deleted: rows.length, drained: rows.length < wanted },
        commands: rows.map((row) => deleteCommand({ entity: records, id: row.record_key, expectedVersion: row.revision })),
      }
    },
  }
}
