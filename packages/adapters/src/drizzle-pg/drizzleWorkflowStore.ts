import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { assertQueueStatsLimit, summarizeQueue, type QueueStats } from "@xonava/core/execution"
import { decodeStoredTraceContext, encodeStoredTraceContext } from "@xonava/core/telemetry"
import { notHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import { validateWorkflowList, retryWorkflowCompensation, WorkflowStateError, assertIssuedWorkflowMigrationPlan, WORKFLOW_MIGRATABLE_STATUSES, type ListWorkflowsArgs, type WorkflowAdminPort, type WorkflowMigrationPlan, type WorkflowPage } from "@xonava/core/workflow"
import { pageFromRows } from "@xonava/core/domain"
import type { StartWorkflowInput, WorkflowFence, WorkflowStore } from "@xonava/core/workflow"
import { createFencingToken, fencingResource } from "@xonava/core/domain"
import { coveringFence } from "../drizzle-shared/fencing"
import type { WorkflowClaim, WorkflowInstance, WorkflowSignal, WorkflowSignalDelivery } from "@xonava/core/workflow"
import { encodeStartAuthority, assertStartableWorkflowId, assertWorkflowSignalDeliverable, assertNoLiveChildrenAtCompletion, assertWorkflowChildPlanAdmissible, WorkflowChildError, type WorkflowChildStartPlan, type WorkflowChildStore } from "@xonava/core/workflow"
import { AUTHORITY_GAP_PROBE_LIMIT, readStoredAuthority } from "../drizzle-shared/executionAuthority"
import { assertWorkflowDurableValue, isWorkflowSignalWait, resolveWorkflowSignalDedupe, validateWorkflowInstancePrune, validateWorkflowSignalPrune, WORKFLOW_PRUNABLE_STATUSES, workflowSignalClosedReason } from "@xonava/core/workflow"
import type { WorkflowInstancePruneRequest, WorkflowInstancePruneResult, WorkflowInstanceRetentionPort, WorkflowSignalPruneRequest, WorkflowSignalPruneResult, WorkflowSignalRetentionPort } from "@xonava/core/workflow"
import { pgSchemaName } from "./pgSchemaName"
import { pgDate } from "./pgUtils"
import { normalizeDrizzleError } from "../drizzle-shared/errors"
import { decodeWorkflowFailure, encodeWorkflowFailure } from "../drizzle-shared/workflowFailureCodec"

interface PgResult { rows: Record<string, unknown>[]; rowCount?: number | null }
interface PgClient { query(text: string, values?: unknown[]): Promise<PgResult>; release?(): void }
interface PgPool extends PgClient { connect(): Promise<PgClient> }

function decode(row: Record<string, unknown>): WorkflowInstance {
  return { id: String(row.id), workflowType: String(row.workflow_type), workflowVersion: Number(row.workflow_version), executionScope: row.execution_scope as WorkflowInstance["executionScope"], status: row.status as WorkflowInstance["status"], currentStep: String(row.current_step), variables: row.variables as WorkflowInstance["variables"], stepAttempt: Number(row.step_attempt), compensationStack: row.compensation_stack as WorkflowInstance["compensationStack"], waitingSignal: row.waiting_signal == null ? null : String(row.waiting_signal), wakeAt: row.wake_at == null ? null : pgDate(row.wake_at), outcome: row.outcome == null ? null : row.outcome as WorkflowInstance["outcome"], revision: Number(row.revision), resumeSignalId: row.resume_signal_id == null ? null : String(row.resume_signal_id), failure: decodeWorkflowFailure(row.failure), authority: readStoredAuthority(row.authority), ...(row.trace_context == null ? {} : { traceContext: decodeStoredTraceContext(row.trace_context) }), parentId: row.parent_id == null ? null : String(row.parent_id), childKey: row.child_key == null ? null : String(row.child_key), depth: Number(row.depth ?? 0), leaseOwner: row.lease_owner == null ? null : String(row.lease_owner), claimToken: row.claim_token == null ? null : String(row.claim_token), leaseExpiresAt: row.lease_expires_at == null ? null : pgDate(row.lease_expires_at), createdAt: pgDate(row.created_at), updatedAt: pgDate(row.updated_at) }
}

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "compensation_failed"])
/** Statuses that end the work of a parent's live children: they are cancelled in the same transaction (docs/spec/workflow.md, "Child workflows"). */
const CASCADING_STATUSES = new Set(["compensating", "failed", "cancelled", "compensation_failed"])
const MAX_CASCADE_LEVELS = 64
const SIGNAL_COLUMNS = "id,instance_id,name,payload,delivered_at"

function decodeSignal(row: Record<string, unknown> | undefined): WorkflowSignal | null {
  if (!row) return null
  const payload: unknown = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  return { id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), payload: payload as Record<string, unknown>, deliveredAt: pgDate(row.delivered_at) }
}

/** The cancellation transition of one row: compensate first when anything was done, else cancelled at once. Used for a root and for every cascaded descendant. */
const CANCEL_SET = `status=CASE WHEN jsonb_array_length(compensation_stack)>0 THEN 'compensating' ELSE 'cancelled' END,outcome=CASE WHEN jsonb_array_length(compensation_stack)>0 THEN NULL ELSE 'cancelled' END,failure=jsonb_build_object('code','CANCELLED','message','Workflow was cancelled','step',current_step,'phase','execute','attempt',step_attempt,'at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),step_attempt=0,waiting_signal=NULL,resume_signal_id=NULL,wake_at=NULL,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()`

/** The columns a committed step writes (parameters $1-$9, $14, $15), shared by the transactional and the single-statement commit. */
const COMMIT_SET = "workflow_version=$1,status=$2,current_step=$3,variables=$4,step_attempt=$5,compensation_stack=$6,waiting_signal=$7,wake_at=$8,outcome=$9,failure=$14,resume_signal_id=$15,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()"

export class DrizzlePgWorkflowStore implements WorkflowStore, WorkflowChildStore, WorkflowSignalRetentionPort, WorkflowInstanceRetentionPort, WorkflowAdminPort {
  readonly supportsChildWorkflows = true as const
  private readonly schema: string
  /** @param options.schema PostgreSQL schema holding `workflows` and `workflow_signals` (default `public`). */
  constructor(private readonly pool: PgPool, options: { schema?: string } = {}) { this.schema = pgSchemaName(options.schema ?? "public") }
  async start(input: StartWorkflowInput): Promise<WorkflowInstance> { assertStartableWorkflowId(input.id); assertWorkflowDurableValue(input.variables); const authority = encodeStartAuthority(input); const trace = encodeStoredTraceContext(input.traceContext, input.authority); const columns = [...(authority === null ? [] : ["authority"]), ...(trace === null ? [] : ["trace_context"])]; const result = await this.pool.query(`INSERT INTO ${this.schema}.workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables${columns.map((column) => `,${column}`).join("")}) VALUES ($1,$2,$3,$4,'pending',$5,$6${columns.map((_, index) => `,$${7 + index}`).join("")}) RETURNING *`, [input.id,input.workflowType,input.workflowVersion,JSON.stringify(input.executionScope),input.initialStep,JSON.stringify(input.variables),...(authority === null ? [] : [authority]), ...(trace === null ? [] : [trace])]); return decode(result.rows[0]!) }
  async get(id: string): Promise<WorkflowInstance | null> { const result = await this.pool.query(`SELECT * FROM ${this.schema}.workflows WHERE id=$1`, [id]); return result.rows[0] ? decode(result.rows[0]) : null }
  async claimDue(args: { workerId: string; limit: number; leaseDurationMs: number; now?: Date; requireAuthority?: boolean }): Promise<readonly WorkflowClaim[]> { if(!Number.isSafeInteger(args.limit)||args.limit<=0||!Number.isFinite(args.leaseDurationMs)||args.leaseDurationMs<0)return []; const result = await this.pool.query(`WITH due AS (SELECT id FROM ${this.schema}.workflows WHERE (status='pending' OR (status='compensating' AND (wake_at IS NULL OR wake_at<=clock_timestamp())) OR (status='waiting' AND wake_at IS NOT NULL AND wake_at<=clock_timestamp())) AND (lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp())${args.requireAuthority === true ? " AND authority IS NOT NULL" : ""} ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT $1) UPDATE ${this.schema}.workflows w SET status=CASE WHEN w.status='waiting' THEN 'pending' ELSE w.status END, lease_owner=$2,claim_token=gen_random_uuid()::text,lease_expires_at=clock_timestamp()+($3*interval '1 millisecond'),step_attempt=step_attempt+1,revision=revision+1,updated_at=clock_timestamp() FROM due WHERE w.id=due.id RETURNING w.*`, [args.limit,args.workerId,args.leaseDurationMs]); return result.rows.map(row => { const instance=decode(row); return { instance, fence: createFencingToken(fencingResource("workflow", instance.id), args.workerId, instance.claimToken!) } }) }
  async queueStats(args: { limit: number }): Promise<QueueStats> {
    assertQueueStatsLimit(args.limit)
    const free = "(lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp())"
    const reads = await Promise.all([
      ["updated_at", "status='pending'", "updated_at"],
      ["wake_at", "status='waiting' AND wake_at<=clock_timestamp()", "wake_at"],
      ["COALESCE(wake_at,updated_at)", "status='compensating' AND (wake_at IS NULL OR wake_at<=clock_timestamp())", "wake_at"],
    ].map(([due, where, order]) => this.pool.query(`SELECT ${due} AS due FROM ${this.schema}.workflows WHERE ${where} AND ${free} ORDER BY ${order} LIMIT $1`, [args.limit])))
    return summarizeQueue(reads.flatMap((read) => read.rows.map((row) => new Date(row.due as string | Date))), args.limit)
  }
  async countWithoutAuthority(): Promise<number> { const result = await this.pool.query(`SELECT count(*) AS waiting FROM (SELECT 1 FROM ${this.schema}.workflows WHERE authority IS NULL AND status NOT IN ('succeeded','failed','cancelled','compensation_failed') LIMIT ${AUTHORITY_GAP_PROBE_LIMIT}) AS authority_gap`); return Number(result.rows[0]?.waiting ?? 0) }
  async assertLease(fence: WorkflowFence): Promise<boolean> { const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false; const result=await this.pool.query(`SELECT 1 FROM ${this.schema}.workflows WHERE id=$1 AND lease_owner=$2 AND claim_token=$3 AND revision=$4 AND lease_expires_at>clock_timestamp()`,[fence.instanceId,claim.owner,claim.token,fence.revision]);return result.rowCount===1 }
  async renewLease(fence: WorkflowFence, extendByMs: number): Promise<boolean> { const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false; if(!Number.isFinite(extendByMs)||extendByMs<=0)return false; const result=await this.pool.query(`UPDATE ${this.schema}.workflows SET lease_expires_at=GREATEST(lease_expires_at,clock_timestamp()+($5*interval '1 millisecond')) WHERE id=$1 AND lease_owner=$2 AND claim_token=$3 AND revision=$4 AND lease_expires_at>clock_timestamp()`,[fence.instanceId,claim.owner,claim.token,fence.revision,extendByMs]);return result.rowCount===1 }
  /**
   * Fenced transition. The workflow row is locked first (`FOR UPDATE`, with the fence in the predicate), then, for a
   * signal wait, the oldest pending receipt of the awaited name is consumed in a NEW statement. Doing both in one
   * statement would let READ COMMITTED evaluate the receipt sub-select against a snapshot taken before the row lock was
   * granted, missing a delivery that committed while this commit waited for the lock: a lost wake. A delivery locks the
   * same row, so it is either committed before the receipt statement runs (the commit consumes it) or runs after this
   * commit and sees the waiting instance (the delivery consumes it).
   */
  async commit(fence: WorkflowFence, next: WorkflowInstance): Promise<boolean> { return this.commitWithChildren(fence, next, []) }
  /**
   * `commit`, and the children the step started: inserted in this transaction, after the fence is verified (a refused fence starts none) and
   * admitted under the parent's row lock against its stored depth and child count, so concurrent commits of one parent cannot both fit under a limit.
   * A refused plan throws `WorkflowChildError` and the whole transaction rolls back. When the committed status ends the parent's work
   * (compensating, failed, cancelled, compensation_failed) its live descendants are cancelled in the same transaction.
   */
  async commitWithChildren(fence: WorkflowFence, next: WorkflowInstance, children: readonly WorkflowChildStartPlan[]): Promise<boolean> {
    const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;
    // A step that starts no child, waits for no signal and does not end the instance needs no lock, no read and no transaction:
    // the one UPDATE carries the whole fence (owner, token, revision, a live lease) and the row lock is taken by the UPDATE itself.
    if (children.length === 0 && !isWorkflowSignalWait(next) && next.status !== "succeeded" && workflowSignalClosedReason(next.status) === null && !CASCADING_STATUSES.has(next.status)) {
      const result = await this.pool.query(`UPDATE ${this.schema}.workflows SET ${COMMIT_SET} WHERE id=$10 AND lease_owner=$11 AND claim_token=$12 AND revision=$13 AND lease_expires_at>clock_timestamp()`, [next.workflowVersion, next.status, next.currentStep, JSON.stringify(next.variables), next.stepAttempt, JSON.stringify(next.compensationStack), next.waitingSignal, next.wakeAt, next.outcome, fence.instanceId, claim.owner, claim.token, fence.revision, encodeWorkflowFailure(next.failure), next.resumeSignalId ?? null])
      return result.rowCount === 1
    }
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      // Starting children locks the tree's root first, then the parent (ancestor before descendant, like every cascade), so the tree-wide count is atomic.
      if (children.length > 0) await this.lockRoot(client, fence.instanceId)
      const locked = await client.query(`SELECT depth,root_id FROM ${this.schema}.workflows WHERE id=$1 AND lease_owner=$2 AND claim_token=$3 AND revision=$4 AND lease_expires_at>clock_timestamp() FOR UPDATE`, [fence.instanceId, claim.owner, claim.token, fence.revision])
      if (locked.rowCount !== 1) { await client.query("ROLLBACK"); return false }
      if (next.status === "succeeded") {
        const live = Number((await client.query(`SELECT count(*) AS n FROM ${this.schema}.workflows WHERE parent_id=$1 AND status NOT IN ('succeeded','failed','cancelled','compensation_failed')`, [fence.instanceId])).rows[0]!.n)
        assertNoLiveChildrenAtCompletion(fence.instanceId, live)
      }
      if (children.length > 0) await this.insertChildren(client, fence.instanceId, Number(locked.rows[0]!.depth), locked.rows[0]!.root_id == null ? fence.instanceId : String(locked.rows[0]!.root_id), children)
      let buffered: string | null = null
      if (isWorkflowSignalWait(next)) {
        const consumed = await client.query(`UPDATE ${this.schema}.workflow_signals SET consumed_at=clock_timestamp(),consumed_revision=$3 WHERE seq=(SELECT seq FROM ${this.schema}.workflow_signals WHERE instance_id=$1 AND name=$2 AND consumed_at IS NULL AND closed_at IS NULL ORDER BY seq LIMIT 1) RETURNING id`, [fence.instanceId, next.waitingSignal, fence.revision + 1])
        buffered = consumed.rows[0] ? String(consumed.rows[0].id) : null
      }
      // A consumed receipt stores the resumed shape (resumeWorkflowFromBufferedSignal): pending, attempt 0, no timer, resume receipt set.
      await client.query(`UPDATE ${this.schema}.workflows SET ${COMMIT_SET} WHERE id=$10 AND lease_owner=$11 AND claim_token=$12 AND revision=$13`, [next.workflowVersion, buffered ? "pending" : next.status, next.currentStep, JSON.stringify(next.variables), buffered ? 0 : next.stepAttempt, JSON.stringify(next.compensationStack), next.waitingSignal, buffered ? null : next.wakeAt, next.outcome, fence.instanceId, claim.owner, claim.token, fence.revision, encodeWorkflowFailure(next.failure), buffered ?? next.resumeSignalId ?? null])
      // An instance that ends takes its pending receipts with it, in this transaction: the instance row is locked, so a delivery either committed
      // before (and is closed here) or runs after this commit and finds the instance terminal (and stores nothing).
      const closedReason = workflowSignalClosedReason(next.status)
      if (closedReason !== null) await this.closePendingSignals(client, [fence.instanceId], closedReason)
      if (CASCADING_STATUSES.has(next.status)) await this.cancelDescendants(client, fence.instanceId)
      await client.query("COMMIT")
      return true
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release?.() }
  }
  /** Locks the root row of the tree `id` belongs to (a root locks only itself, which the fence lock does next). `root_id` never changes, so reading it unlocked is safe. */
  private async lockRoot(client: PgClient, id: string): Promise<void> {
    const found = await client.query(`SELECT root_id FROM ${this.schema}.workflows WHERE id=$1`, [id])
    const rootId = found.rows[0]?.root_id
    if (rootId != null) await client.query(`SELECT 1 FROM ${this.schema}.workflows WHERE id=$1 FOR UPDATE`, [String(rootId)])
  }
  /** Admits and inserts the plans of one commit. The parent row is locked by the caller, so the count read here cannot move. */
  private async insertChildren(client: PgClient, parentId: string, parentDepth: number, rootId: string, children: readonly WorkflowChildStartPlan[]): Promise<void> {
    const existing = Number((await client.query(`SELECT count(*) AS n FROM ${this.schema}.workflows WHERE parent_id=$1`, [parentId])).rows[0]!.n)
    const treeDescendants = Number((await client.query(`SELECT count(*) AS n FROM ${this.schema}.workflows WHERE root_id=$1`, [rootId])).rows[0]!.n)
    for (const plan of children) assertWorkflowChildPlanAdmissible(plan, { parentId, parentDepth, existingChildren: existing, planned: children.length, treeDescendants })
    for (const plan of children) {
      const trace = encodeStoredTraceContext(plan.traceContext, plan.authority)
      const inserted = await client.query(`INSERT INTO ${this.schema}.workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,authority,parent_id,child_key,depth,root_id,settle_pending_at${trace === null ? "" : ",trace_context"}) VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,clock_timestamp()${trace === null ? "" : ",$12"}) ON CONFLICT DO NOTHING RETURNING id`, [plan.childId, plan.workflowType, plan.workflowVersion, JSON.stringify(plan.executionScope), plan.initialStep, JSON.stringify(plan.variables), encodeStartAuthority(plan), parentId, plan.key, parentDepth + 1, rootId, ...(trace === null ? [] : [trace])])
      if (inserted.rowCount !== 1) throw new WorkflowChildError(`Child key ${plan.key} already exists for ${parentId}, and a parent starts each child key only once. Fix: use a different child key, or reuse the child that already exists instead of starting it again.`, "CHILD_KEY_DUPLICATE")
    }
  }
  /**
   * Cancels every live descendant of `rootId`, level by level, inside the caller's transaction. Each level is selected FOR UPDATE (latest committed
   * rows under READ COMMITTED) after its parents were updated, so a child whose commit was in flight has either committed its own children (seen by
   * the next level) or loses its fence to this update. Locks are taken from ancestor to descendant everywhere, never the reverse.
   */
  private async cancelDescendants(client: PgClient, rootId: string): Promise<void> {
    let frontier = [rootId]
    for (let level = 0; frontier.length > 0; level++) {
      if (level > MAX_CASCADE_LEVELS) throw new WorkflowStateError("Workflow child hierarchy is deeper than any limit allows")
      const kids = (await client.query(`SELECT id,status FROM ${this.schema}.workflows WHERE parent_id = ANY($1) ORDER BY id FOR UPDATE`, [frontier])).rows
      const live = kids.filter((kid) => !TERMINAL_STATUSES.has(String(kid.status)) && kid.status !== "compensating").map((kid) => String(kid.id))
      if (live.length > 0) {
        const cancelled = await client.query(`UPDATE ${this.schema}.workflows SET ${CANCEL_SET} WHERE id = ANY($1) AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating') RETURNING id,status`, [live])
        const ended = cancelled.rows.filter((row) => row.status === "cancelled").map((row) => String(row.id))
        if (ended.length > 0) await this.closePendingSignals(client, ended, "cancelled")
      }
      frontier = kids.map((kid) => String(kid.id))
    }
  }
  /**
   * Records a signal receipt and, when the instance is waiting for that name, consumes the oldest pending receipt of the
   * name and wakes the instance. The instance row is locked FOR UPDATE before anything is inserted: deliveries and
   * commits of one instance serialize there, so the per-instance delivery order (`seq`) is the commit order and a
   * delivery can never miss a concurrent wait commit. A missing instance yields `{ delivered: false, duplicate: false }`
   * instead of a foreign-key failure, as does a terminal one (nothing is stored). Other provider failures are normalized.
   */
  async deliverSignal(signal: WorkflowSignalDelivery): Promise<{delivered:boolean;duplicate:boolean}> {
    assertWorkflowSignalDeliverable(signal)
    const global = resolveWorkflowSignalDedupe(signal.dedupe) === "global"
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const instance = await client.query(`SELECT status,wake_at,waiting_signal,revision FROM ${this.schema}.workflows WHERE id=$1 FOR UPDATE`, [signal.instanceId])
      const row = instance.rows[0]
      if (!row) { await client.query("ROLLBACK"); return { delivered: false, duplicate: false } }
      // A receipt id is unique per instance (the unique key), even when this instance is terminal. `dedupe: "global"` widens the
      // check to every instance; concurrent global deliveries of one id serialize on a transaction-scoped advisory lock, so the
      // loser sees the winner's committed row.
      if (global) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${this.schema}.workflow_signals:${signal.id}`])
      // The per-instance duplicate is what the insert below detects (its conflict key), so it is read first only where the insert is not
      // reached or does not see it: a global check across instances, and a terminal instance (a duplicate there still answers as one).
      const terminal = TERMINAL_STATUSES.has(String(row.status))
      if ((global || terminal) && (await client.query(`SELECT 1 FROM ${this.schema}.workflow_signals WHERE id=$1${global ? "" : " AND instance_id=$2"} LIMIT 1`, global ? [signal.id] : [signal.id, signal.instanceId])).rowCount === 1) { await client.query("ROLLBACK"); return { delivered: false, duplicate: true } }
      if (terminal) { await client.query("ROLLBACK"); return { delivered: false, duplicate: false } }
      const inserted = await client.query(`INSERT INTO ${this.schema}.workflow_signals (id,instance_id,name,payload) VALUES ($1,$2,$3,$4) ON CONFLICT (instance_id,id) DO NOTHING RETURNING id`, [signal.id, signal.instanceId, signal.name, JSON.stringify(signal.payload)])
      // Same (instance, id) inserted concurrently by a delivery that did not hold our row lock: the loser is a duplicate.
      if (inserted.rowCount !== 1) { await client.query("ROLLBACK"); return { delivered: false, duplicate: true } }
      if (row.status === "waiting" && row.wake_at == null && row.waiting_signal === signal.name) {
        // Consume the oldest pending receipt of the name and wake the instance in one statement (the receipt just inserted guarantees one exists).
        await client.query(`WITH consumed AS (UPDATE ${this.schema}.workflow_signals SET consumed_at=clock_timestamp(),consumed_revision=$3 WHERE seq=(SELECT seq FROM ${this.schema}.workflow_signals WHERE instance_id=$1 AND name=$2 AND consumed_at IS NULL AND closed_at IS NULL ORDER BY seq LIMIT 1) RETURNING id) UPDATE ${this.schema}.workflows SET status='pending',wake_at=NULL,step_attempt=0,resume_signal_id=(SELECT id FROM consumed),revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [signal.instanceId, signal.name, Number(row.revision) + 1])
      }
      await client.query("COMMIT")
      return { delivered: true, duplicate: false }
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw normalizeDrizzleError(error, "postgresql")
    } finally { client.release?.() }
  }
  /** Closes the pending receipts of an instance that ended. A separate statement after the row update, so under READ COMMITTED it sees every delivery that committed while the update waited for the row lock. */
  private async closePendingSignals(client: PgClient, instanceIds: readonly string[], reason: string): Promise<void> {
    await client.query(`UPDATE ${this.schema}.workflow_signals SET closed_at=clock_timestamp(),closed_reason=$2 WHERE instance_id = ANY($1) AND consumed_at IS NULL AND closed_at IS NULL`, [instanceIds, reason])
  }
  /** Cancels an instance that is not terminal or compensating; one with nothing to compensate is cancelled at once and its pending receipts are closed in the same transaction. */
  async cancel(id: string): Promise<boolean> {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const result=await client.query(`UPDATE ${this.schema}.workflows SET ${CANCEL_SET} WHERE id=$1 AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating') RETURNING status`,[id])
      if (result.rowCount !== 1) { await client.query("ROLLBACK"); return false }
      const closedReason = workflowSignalClosedReason(result.rows[0]!.status as WorkflowInstance["status"])
      if (closedReason !== null) await this.closePendingSignals(client, [id], closedReason)
      // Cancelling a parent cancels its running children, transitively, in this same transaction: the cancellation is durable.
      await this.cancelDescendants(client, id)
      await client.query("COMMIT")
      return true
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release?.() }
  }
  /** Ended children whose result is not delivered yet, oldest first (`WorkflowChildStore`). */
  async listUnsettledChildren(limit: number): Promise<readonly WorkflowInstance[]> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.workflows WHERE settle_pending_at IS NOT NULL AND status IN ('succeeded','failed','cancelled','compensation_failed') ORDER BY settle_pending_at,id LIMIT $1`, [limit])
    return result.rows.map(decode)
  }
  /** Idempotent; only an ended child is marked, and nothing else about the row (its revision included) changes. */
  async markChildSettled(childId: string): Promise<void> {
    await this.pool.query(`UPDATE ${this.schema}.workflows SET settle_pending_at=NULL WHERE id=$1 AND settle_pending_at IS NOT NULL AND status IN ('succeeded','failed','cancelled','compensation_failed')`, [childId])
  }
  async listChildren(parentId: string, limit: number): Promise<readonly WorkflowInstance[]> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.workflows WHERE parent_id=$1 ORDER BY child_key LIMIT $2`, [parentId, limit])
    return result.rows.map(decode)
  }
  /** The receipts a signal prune selects: closed ones, then consumed ones no instance names as its resume receipt, past the window ($1). Shared with the dry-run count. */
  private signalSelection() {
    const signals = `${this.schema}.workflow_signals`
    const cutoff = (column: string) => `${column} < clock_timestamp() - ($1 * interval '1 millisecond')`
    const unreferenced = (alias: string) => `NOT EXISTS (SELECT 1 FROM ${this.schema}.workflows w WHERE w.id = ${alias}.instance_id AND w.resume_signal_id = ${alias}.id)`
    return { signals, cutoff, unreferenced }
  }
  /** Dry run: how many receipts `prune` would select now (closed, plus consumed and unreferenced), at most `cap`; reads only, takes no lock. */
  async countPrunable(request: WorkflowSignalPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateWorkflowSignalPrune(request)
    const { signals, cutoff, unreferenced } = this.signalSelection()
    const unheld = (alias: string) => notHeld(pgHoldTables(this.schema), { tenant: `(SELECT hw.execution_scope ->> 'tenantId' FROM ${this.schema}.workflows hw WHERE hw.id = ${alias}.instance_id)` })
    const result = await this.pool.query(`SELECT (SELECT count(*) FROM (SELECT 1 FROM ${signals} q WHERE ${cutoff("q.closed_at")} AND ${unheld("q")} LIMIT $2) AS a)::int + (SELECT count(*) FROM (SELECT 1 FROM ${signals} q WHERE ${cutoff("q.consumed_at")} AND ${unheld("q")} AND ${unreferenced("q")} LIMIT $2) AS b)::int AS n`, [olderThanMs, request.cap])
    return pruneCountOf(Number(result.rows[0]?.n), request.cap)
  }
  /**
   * Deletes settled receipts older than `olderThanMs` by the database clock: closed receipts (the instance ended), then consumed ones the
   * instance no longer names as the receipt of its current step. Two bounded statements share the limit; rows are locked with SKIP LOCKED and
   * the age (and the resume reference) is checked again on delete, so a prune never races a delivery or a commit into an inconsistent state.
   */
  async prune(request: WorkflowSignalPruneRequest): Promise<WorkflowSignalPruneResult> {
    const { olderThanMs, limit } = validateWorkflowSignalPrune(request)
    const { signals, cutoff, unreferenced } = this.signalSelection()
    const unheld = (alias: string) => notHeld(pgHoldTables(this.schema), { tenant: `(SELECT hw.execution_scope ->> 'tenantId' FROM ${this.schema}.workflows hw WHERE hw.id = ${alias}.instance_id)` })
    const statement = (column: string, extra: (alias: string) => string) => `DELETE FROM ${signals} s WHERE s.seq = ANY(ARRAY(SELECT q.seq FROM ${signals} q WHERE ${cutoff(`q.${column}`)}${extra("q")} AND ${unheld("q")} ORDER BY q.${column}, q.seq LIMIT $2 FOR UPDATE SKIP LOCKED)) AND ${cutoff(`s.${column}`)}${extra("s")} AND ${unheld("s")}`
    const closed = (await this.pool.query(statement("closed_at", () => ""), [olderThanMs, limit])).rowCount ?? 0
    const consumed = closed >= limit ? 0 : (await this.pool.query(statement("consumed_at", (alias) => ` AND ${unreferenced(alias)}`), [olderThanMs, limit - closed])).rowCount ?? 0
    return { deleted: closed + consumed }
  }
  /** What makes an instance prunable ($1 is the window): finished, old, no child, and a parent that is finished or gone. The prune and its dry-run count both use it. */
  private instanceConditions(alias: string, statuses: string): string {
    const workflows = `${this.schema}.workflows`
    const finished = WORKFLOW_PRUNABLE_STATUSES.map((status) => `'${status}'`).join(",")
    // OFFSET 0 keeps the parent check a lookup by key for each row. Without it the planner may make it a join that reads the whole table for unfinished parents.
    return `${notHeld(pgHoldTables(this.schema), { tenant: `(${alias}.execution_scope ->> 'tenantId')` }, false)} AND ${alias}.status IN (${statuses}) AND ${alias}.updated_at < now() - ($1 * interval '1 millisecond') AND NOT EXISTS (SELECT 1 FROM ${workflows} c WHERE c.parent_id = ${alias}.id) AND NOT EXISTS (SELECT 1 FROM ${workflows} p WHERE p.id = ${alias}.parent_id AND p.status NOT IN (${finished}) OFFSET 0)`
  }
  /**
   * Dry run: how many instances `pruneInstances` would select now, at most `cap`; reads only, takes no lock. A parent whose children are in the same
   * selection is not counted until they are gone (a real run deletes a tree from the leaves up, over several batches), so a tree's count grows run by run.
   */
  async countPrunableInstances(request: WorkflowInstancePruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateWorkflowInstancePrune(request)
    const finished = WORKFLOW_PRUNABLE_STATUSES.map((status) => `'${status}'`).join(",")
    const result = await this.pool.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${this.schema}.workflows q WHERE ${this.instanceConditions("q", finished)} LIMIT $2) AS selected`, [olderThanMs, request.cap])
    return pruneCountOf(Number(result.rows[0]?.n), request.cap)
  }
  /**
   * Deletes finished instances last updated more than `olderThanMs` ago by the database clock, with their signal receipts, in one statement: an instance is
   * prunable when it is finished, no instance names it as parent, and its parent (if any) is finished or gone, so a tree goes from the leaves up. Rows are locked
   * with SKIP LOCKED and every condition is checked again on delete, so an instance reopened by `reopenCompensation` or a child started meanwhile is kept.
   */
  async pruneInstances(request: WorkflowInstancePruneRequest): Promise<WorkflowInstancePruneResult> {
    const { olderThanMs, limit } = validateWorkflowInstancePrune(request)
    const workflows = `${this.schema}.workflows`
    const finished = WORKFLOW_PRUNABLE_STATUSES.map((status) => `'${status}'`).join(",")
    // A root has no parent, so its parent check finds no row and passes without a guard of its own.
    const conditions = (alias: string, statuses: string) => this.instanceConditions(alias, statuses)
    const prunable = (alias: string) => conditions(alias, finished)
    // One ordered, limited read per finished status: each walks `(status, updated_at)` in order and stops after `limit` rows, so a batch reads about
    // `limit` rows however large the prunable backlog is (one sort across the statuses would read all of it). The oldest `limit` of the branches are then
    // locked by primary key; the delete checks every condition again.
    const branches = WORKFLOW_PRUNABLE_STATUSES.map((status) => `(SELECT q.id, q.updated_at FROM ${workflows} q WHERE ${conditions("q", `'${status}'`)} ORDER BY q.updated_at, q.id LIMIT $2)`).join(" UNION ALL ")
    const picked = `SELECT l.id FROM ${workflows} l WHERE l.id IN (SELECT u.id FROM (${branches}) u ORDER BY u.updated_at, u.id LIMIT $2) ORDER BY l.updated_at, l.id FOR UPDATE SKIP LOCKED`
    const result = await this.pool.query(
      `WITH picked AS MATERIALIZED (${picked}), gone AS (DELETE FROM ${workflows} w USING picked WHERE w.id = picked.id AND ${prunable("w")} RETURNING w.id), receipts AS (DELETE FROM ${this.schema}.workflow_signals s WHERE s.instance_id IN (SELECT id FROM gone)) SELECT count(*)::int AS deleted FROM gone`,
      [olderThanMs, limit],
    )
    return { deleted: Number(result.rows[0]?.deleted ?? 0) }
  }
  /** Ascending instance id inside the optional status, type and exact execution scope filters; see WorkflowAdminPort. */
  async list(args: ListWorkflowsArgs): Promise<WorkflowPage> {
    const page = validateWorkflowList(args)
    const where: string[] = []; const values: unknown[] = []
    const bind = (value: unknown) => { values.push(value); return `$${values.length}` }
    if (page.status !== undefined) where.push(`status=${bind(page.status)}`)
    if (page.workflowType !== undefined) where.push(`workflow_type=${bind(page.workflowType)}`)
    if (page.workflowVersion !== undefined) where.push(`workflow_version=${bind(page.workflowVersion)}`)
    if (page.scope !== undefined) where.push(`execution_scope->>'kind'=${bind(page.scope.kind)} AND execution_scope->>'${page.scope.field}'=${bind(page.scope.value)}`)
    if (page.cursor !== undefined) where.push(`id>${bind(page.cursor)}`)
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.workflows${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id LIMIT ${bind(page.limit + 1)}`, values)
    const { items, nextCursor } = pageFromRows(result.rows.map(decode), page.limit, (instance) => instance.id)
    return { instances: items, nextCursor }
  }
  /** Compare-and-set on the status and revision read: a concurrent change makes it not applied. A terminal instance holds no lease. */
  async reopenCompensation(instanceId: string, now: Date = new Date()): Promise<boolean> {
    const current = await this.get(instanceId)
    if (!current) return false
    let next: WorkflowInstance
    try { next = retryWorkflowCompensation(current, now) } catch (error) { if (error instanceof WorkflowStateError) return false; throw error }
    const result = await this.pool.query(`UPDATE ${this.schema}.workflows SET status=$1,outcome=$2,step_attempt=$3,wake_at=$4,revision=$5,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$6 AND status='compensation_failed' AND revision=$7`, [next.status, next.outcome, next.stepAttempt, next.wakeAt, next.revision, instanceId, current.revision])
    return result.rowCount === 1
  }
  /**
   * Applies a migration plan issued by core (see `WorkflowAdminPort.migrateVersion`) in one compare-and-set on the revision, version, type and status
   * the plan was read at and on the lease being free (by the database clock): a claim or commit that raced it moved the revision, so nothing changes.
   */
  async migrateVersion(plan: WorkflowMigrationPlan): Promise<boolean> {
    assertIssuedWorkflowMigrationPlan(plan)
    const result = await this.pool.query(`UPDATE ${this.schema}.workflows SET workflow_version=$1,variables=$2,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$3 AND workflow_type=$4 AND workflow_version=$5 AND revision=$6 AND status IN (${WORKFLOW_MIGRATABLE_STATUSES.map((_status, index) => `$${index + 7}`).join(",")}) AND (lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp())`, [plan.toVersion, JSON.stringify(plan.variables), plan.instanceId, plan.workflowType, plan.fromVersion, plan.expectedRevision, ...WORKFLOW_MIGRATABLE_STATUSES])
    return result.rowCount === 1
  }
  /** The latest receipt of this name by delivery order, pending or consumed (name-based lookup; see `getSignalById`). */
  async getSignal(instanceId: string, name: string): Promise<WorkflowSignal | null> { const result = await this.pool.query(`SELECT ${SIGNAL_COLUMNS} FROM ${this.schema}.workflow_signals WHERE instance_id=$1 AND name=$2 ORDER BY seq DESC LIMIT 1`, [instanceId, name]); return decodeSignal(result.rows[0]) }
  /** The receipt with this id for this instance, pending or consumed. */
  async getSignalById(instanceId: string, signalId: string): Promise<WorkflowSignal | null> { const result = await this.pool.query(`SELECT ${SIGNAL_COLUMNS} FROM ${this.schema}.workflow_signals WHERE instance_id=$1 AND id=$2`, [instanceId, signalId]); return decodeSignal(result.rows[0]) }

  static { explainMissingDomain(this.prototype, "postgres") }
}
