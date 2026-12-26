import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { assertQueueStatsLimit, summarizeQueue, type QueueStats } from "@xonava/core/execution"
import { decodeStoredTraceContext, encodeStoredTraceContext } from "@xonava/core/telemetry"
import { D1_HOLD_TABLES, notHeld } from "../drizzle-shared/holdGuard"
import { validateWorkflowList, retryWorkflowCompensation, WorkflowStateError, assertIssuedWorkflowMigrationPlan, WORKFLOW_MIGRATABLE_STATUSES, type ListWorkflowsArgs, type WorkflowAdminPort, type WorkflowMigrationPlan, type WorkflowPage } from "@xonava/core/workflow"
import { pageFromRows } from "@xonava/core/domain"
import { encodeStartAuthority, assertStartableWorkflowId, assertWorkflowSignalDeliverable, assertNoLiveChildrenAtCompletion, assertWorkflowChildPlanAdmissible, WorkflowChildError, type WorkflowChildStartPlan, type WorkflowChildStore } from "@xonava/core/workflow"
import { createFencingToken, fencingResource } from "@xonava/core/domain"
import { coveringFence } from "../drizzle-shared/fencing"
import { AUTHORITY_GAP_PROBE_LIMIT, readStoredAuthority } from "../drizzle-shared/executionAuthority"
import type { StartWorkflowInput, WorkflowFence, WorkflowStore } from "@xonava/core/workflow"
import type { WorkflowClaim, WorkflowInstance, WorkflowSignal, WorkflowSignalDelivery } from "@xonava/core/workflow"
import { assertWorkflowDurableValue, isWorkflowSignalWait, resolveWorkflowSignalDedupe, validateWorkflowInstancePrune, validateWorkflowSignalPrune, WORKFLOW_PRUNABLE_STATUSES, workflowSignalClosedReason } from "@xonava/core/workflow"
import type { WorkflowInstancePruneRequest, WorkflowInstancePruneResult, WorkflowInstanceRetentionPort, WorkflowSignalPruneRequest, WorkflowSignalPruneResult, WorkflowSignalRetentionPort } from "@xonava/core/workflow"
import { decodeWorkflowFailure, encodeWorkflowFailure } from "../drizzle-shared/workflowFailureCodec"

interface D1Result { success: boolean; meta?: { changes?: number }; results?: Record<string, unknown>[] }
interface Statement { bind(...values: unknown[]): Statement; run(): Promise<D1Result>; all(): Promise<D1Result>; first<T=Record<string,unknown>>(): Promise<T|null> }
interface D1Database { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<D1Result[]> }
function date(value: unknown): Date|null { return value==null ? null : new Date(Number(value)) }
function decode(row: Record<string,unknown>): WorkflowInstance { return { id:String(row.id),workflowType:String(row.workflow_type),workflowVersion:Number(row.workflow_version),executionScope:JSON.parse(String(row.execution_scope)),status:row.status as WorkflowInstance["status"],currentStep:String(row.current_step),variables:JSON.parse(String(row.variables)),stepAttempt:Number(row.step_attempt),compensationStack:JSON.parse(String(row.compensation_stack)),waitingSignal:row.waiting_signal==null?null:String(row.waiting_signal),wakeAt:date(row.wake_at_ms),outcome:row.outcome==null?null:row.outcome as WorkflowInstance["outcome"],revision:Number(row.revision),resumeSignalId:row.resume_signal_id==null?null:String(row.resume_signal_id),failure:decodeWorkflowFailure(row.failure),authority:readStoredAuthority(row.authority),...(row.trace_context==null?{}:{traceContext:decodeStoredTraceContext(row.trace_context)}),parentId:row.parent_id==null?null:String(row.parent_id),childKey:row.child_key==null?null:String(row.child_key),depth:Number(row.depth??0),leaseOwner:row.lease_owner==null?null:String(row.lease_owner),claimToken:row.claim_token==null?null:String(row.claim_token),leaseExpiresAt:date(row.lease_expires_at_ms),createdAt:new Date(Number(row.created_at_ms)),updatedAt:new Date(Number(row.updated_at_ms)) } }
const NOW = "CAST(unixepoch('subsec')*1000 AS INTEGER)"
const TERMINAL = "('succeeded','failed','cancelled','compensation_failed')"
/** Statuses that end the work of a parent's live children: they are cancelled in the same batch (docs/spec/workflow.md, "Child workflows"). */
const CASCADING = new Set(["compensating","failed","cancelled","compensation_failed"])
const ENDED_SQL = "('succeeded','failed','cancelled','compensation_failed')"
const CASCADING_SQL = "('compensating','failed','cancelled','compensation_failed')"
/** The cancellation transition of one row: compensate first when anything was done, else cancelled at once. Used for a root and for every cascaded descendant. */
const CANCEL_SET = "status=CASE WHEN json_array_length(compensation_stack)>0 THEN 'compensating' ELSE 'cancelled' END,outcome=CASE WHEN json_array_length(compensation_stack)>0 THEN NULL ELSE 'cancelled' END,failure=json_object('code','CANCELLED','message','Workflow was cancelled','step',current_step,'phase','execute','attempt',step_attempt,'at',strftime('%Y-%m-%dT%H:%M:%fZ','now')),step_attempt=0,waiting_signal=NULL,resume_signal_id=NULL,wake_at_ms=NULL,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at_ms=NULL,updated_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)"
/** Every descendant of the parent bound to `?`, at any depth. */
const DESCENDANTS = "WITH RECURSIVE d(id) AS (SELECT id FROM framework_workflows WHERE parent_id=? UNION ALL SELECT w.id FROM framework_workflows w JOIN d ON w.parent_id=d.id)"
function decodeSignal(row: Record<string,unknown>|null): WorkflowSignal|null { if(!row) return null; let payload:unknown; try { payload=JSON.parse(String(row.payload)) } catch { return null } if(!payload||typeof payload!=="object"||Array.isArray(payload)) return null; return { id:String(row.id),instanceId:String(row.instance_id),name:String(row.name),payload:payload as Record<string,unknown>,deliveredAt:new Date(Number(row.delivered_at_ms)) } }
export class DrizzleD1WorkflowStore implements WorkflowStore, WorkflowChildStore, WorkflowSignalRetentionPort, WorkflowInstanceRetentionPort, WorkflowAdminPort {
  readonly supportsChildWorkflows = true as const
  constructor(private readonly db:D1Database){}
  async start(input:StartWorkflowInput):Promise<WorkflowInstance>{ assertStartableWorkflowId(input.id); assertWorkflowDurableValue(input.variables); const authority=encodeStartAuthority(input); const trace=encodeStoredTraceContext(input.traceContext,input.authority); await this.db.prepare(`INSERT INTO framework_workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables${authority===null?"":",authority"}${trace===null?"":",trace_context"},created_at_ms,updated_at_ms) VALUES (?,?,?,?, 'pending',?,?${authority===null?"":",?"}${trace===null?"":",?"},CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER))`).bind(input.id,input.workflowType,input.workflowVersion,JSON.stringify(input.executionScope),input.initialStep,JSON.stringify(input.variables),...(authority===null?[]:[authority]),...(trace===null?[]:[trace])).run(); return (await this.get(input.id))! }
  /** Ascending instance id inside the optional status, type and exact execution scope filters; see WorkflowAdminPort. */
  async list(args:ListWorkflowsArgs):Promise<WorkflowPage>{const page=validateWorkflowList(args);const where:string[]=[];const values:unknown[]=[];if(page.status!==undefined){where.push("status=?");values.push(page.status)}if(page.workflowType!==undefined){where.push("workflow_type=?");values.push(page.workflowType)}if(page.workflowVersion!==undefined){where.push("workflow_version=?");values.push(page.workflowVersion)}if(page.scope!==undefined){where.push(`json_extract(execution_scope,'$.kind')=? AND json_extract(execution_scope,'$.${page.scope.field}')=?`);values.push(page.scope.kind,page.scope.value)}if(page.cursor!==undefined){where.push("id>?");values.push(page.cursor)}values.push(page.limit+1);const result=await this.db.prepare(`SELECT * FROM framework_workflows${where.length?` WHERE ${where.join(" AND ")}`:""} ORDER BY id LIMIT ?`).bind(...values).all();const {items,nextCursor}=pageFromRows((result.results??[]).map(decode),page.limit,(instance)=>instance.id);return {instances:items,nextCursor}}
  /** Compare-and-set on the status and revision read: a concurrent change makes it not applied. A terminal instance holds no lease. */
  async reopenCompensation(instanceId:string,now:Date=new Date()):Promise<boolean>{const current=await this.get(instanceId);if(!current)return false;let next:WorkflowInstance;try{next=retryWorkflowCompensation(current,now)}catch(error){if(error instanceof WorkflowStateError)return false;throw error}const result=await this.db.prepare(`UPDATE framework_workflows SET status=?,outcome=?,step_attempt=?,wake_at_ms=?,revision=?,lease_owner=NULL,claim_token=NULL,lease_expires_at_ms=NULL,updated_at_ms=${NOW} WHERE id=? AND status='compensation_failed' AND revision=?`).bind(next.status,next.outcome,next.stepAttempt,next.wakeAt?next.wakeAt.getTime():null,next.revision,instanceId,current.revision).run();return result.meta?.changes===1}
  /** Applies a migration plan issued by core in one compare-and-set on the revision, version, type and status it was read at and on the lease being free (by the database clock); see `WorkflowAdminPort.migrateVersion`. */
  async migrateVersion(plan:WorkflowMigrationPlan):Promise<boolean>{assertIssuedWorkflowMigrationPlan(plan);const result=await this.db.prepare(`UPDATE framework_workflows SET workflow_version=?,variables=?,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at_ms=NULL,updated_at_ms=${NOW} WHERE id=? AND workflow_type=? AND workflow_version=? AND revision=? AND status IN (${WORKFLOW_MIGRATABLE_STATUSES.map(()=>"?").join(",")}) AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms<=${NOW})`).bind(plan.toVersion,JSON.stringify(plan.variables),plan.instanceId,plan.workflowType,plan.fromVersion,plan.expectedRevision,...WORKFLOW_MIGRATABLE_STATUSES).run();return result.meta?.changes===1}
  async get(id:string):Promise<WorkflowInstance|null>{ const row=await this.db.prepare("SELECT * FROM framework_workflows WHERE id=?").bind(id).first(); return row?decode(row):null }
  async queueStats(args:{limit:number}):Promise<QueueStats>{
    assertQueueStatsLimit(args.limit)
    const now="CAST(unixepoch('subsec')*1000 AS INTEGER)"
    const free=`(lease_expires_at_ms IS NULL OR lease_expires_at_ms<=${now})`
    const reads=await Promise.all([["updated_at_ms","status='pending'","updated_at_ms"],["wake_at_ms",`status='waiting' AND wake_at_ms<=${now}`,"wake_at_ms"],["COALESCE(wake_at_ms,updated_at_ms)",`status='compensating' AND (wake_at_ms IS NULL OR wake_at_ms<=${now})`,"wake_at_ms"]]
      .map(([due,where,order])=>this.db.prepare(`SELECT ${due} AS due FROM framework_workflows WHERE ${where} AND ${free} ORDER BY ${order} LIMIT ?`).bind(args.limit).all()))
    return summarizeQueue(reads.flatMap((read)=>((read.results??[]) as {due:number}[]).map((row)=>new Date(Number(row.due)))),args.limit)
  }
  async countWithoutAuthority():Promise<number>{ const row=await this.db.prepare(`SELECT COUNT(*) AS waiting FROM (SELECT 1 FROM framework_workflows WHERE authority IS NULL AND status NOT IN ('succeeded','failed','cancelled','compensation_failed') LIMIT ${AUTHORITY_GAP_PROBE_LIMIT})`).first<Record<string,unknown>>(); return Number(row?.waiting??0) }
  async claimDue(args:{workerId:string;limit:number;leaseDurationMs:number;now?:Date;requireAuthority?:boolean}):Promise<readonly WorkflowClaim[]>{ if(!Number.isSafeInteger(args.limit)||args.limit<=0||!Number.isFinite(args.leaseDurationMs)||args.leaseDurationMs<0)return []; const token=crypto.randomUUID(); const result=await this.db.prepare(`UPDATE framework_workflows SET status=CASE WHEN status='waiting' THEN 'pending' ELSE status END,lease_owner=?,claim_token=?,lease_expires_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)+?,step_attempt=step_attempt+1,revision=revision+1,updated_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN (SELECT id FROM framework_workflows WHERE (status='pending' OR (status='compensating' AND (wake_at_ms IS NULL OR wake_at_ms<=CAST(unixepoch('subsec')*1000 AS INTEGER))) OR (status='waiting' AND wake_at_ms IS NOT NULL AND wake_at_ms<=CAST(unixepoch('subsec')*1000 AS INTEGER))) AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms<=CAST(unixepoch('subsec')*1000 AS INTEGER))${args.requireAuthority===true?" AND authority IS NOT NULL":""} ORDER BY updated_at_ms LIMIT ?) RETURNING *`).bind(args.workerId,token,args.leaseDurationMs,args.limit).all(); return (result.results??[]).map(row=>{const instance=decode(row);return {instance,fence:createFencingToken(fencingResource("workflow",instance.id),args.workerId,token)}}) }
  async assertLease(fence:WorkflowFence){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;const row=await this.db.prepare("SELECT id FROM framework_workflows WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at_ms>CAST(unixepoch('subsec')*1000 AS INTEGER)").bind(fence.instanceId,claim.owner,claim.token,fence.revision).first();return row!==null}
  async renewLease(fence:WorkflowFence,extendByMs:number){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;if(!Number.isFinite(extendByMs)||extendByMs<=0)return false;const result=await this.db.prepare("UPDATE framework_workflows SET lease_expires_at_ms=MAX(lease_expires_at_ms,CAST(unixepoch('subsec')*1000 AS INTEGER)+?) WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at_ms>CAST(unixepoch('subsec')*1000 AS INTEGER)").bind(extendByMs,fence.instanceId,claim.owner,claim.token,fence.revision).run();return result.meta?.changes===1}
  /**
   * Fenced transition as one atomic `db.batch`. A batch cannot branch on a statement's result, so each statement is
   * state-conditional: for a signal wait, (1) consumes the oldest pending receipt of the awaited name, guarded by
   * EXISTS on the fenced row and recording `consumed_revision = fence.revision + 1`; (2) updates the workflow row inside
   * the fence, taking `resume_signal_id` from the receipt consumed at that revision and switching to the resumed shape
   * (pending, attempt 0, no timer) when there is one; (3) un-consumes, only when (2) changed nothing, the receipt (1) just
   * consumed. Acceptance is the workflow update's change count.
   *
   * Statement (3) exists because the fence compares the lease with the statement's own 'now' (SQLite evaluates
   * `unixepoch('subsec')` per statement), so a lease can still be valid for (1) and be expired for (2); (1) would then
   * leave a receipt consumed at `revision + 1` while the commit is rejected and the instance never reaches that
   * revision: a lost signal, although a rejected commit consumes nothing. (3) is scoped to the batch's own effect:
   * `changes()` is the row count of (2); a receipt carries `consumed_revision = fence.revision + 1` only if some
   * transition produced that revision (it consumes and bumps the revision in one batch, so the instance would no longer
   * be at `fence.revision`) or this very batch consumed it before the fence failed. The `revision = fence.revision`
   * condition excludes the former, so a stale or repeated fence never touches a receipt a completed transition consumed.
   */
  async commit(f:WorkflowFence,next:WorkflowInstance):Promise<boolean>{ return this.commitWithChildren(f,next,[]) }
  /**
   * `commit`, and the children the step started, in the same atomic batch. A batch cannot branch, so each child insert is guarded by `changes()=1`, the
   * row count of the statement before it: the fenced update of the parent for the first, the previous insert for the rest. A refused fence changes
   * nothing, so no child is inserted. The plans are admitted (depth, child count) against the parent's stored state before the batch; only the parent's own
   * fenced commits add children, so the state read cannot move before the guarded batch runs. A duplicate child key fails the batch (rolled back as one).
   * When the committed status ends the parent's work its live descendants are cancelled by one more statement of the batch, guarded by the parent's state.
   */
  async commitWithChildren(f:WorkflowFence,next:WorkflowInstance,children:readonly WorkflowChildStartPlan[]):Promise<boolean>{
    const fence=f;const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;
    const fenced=`id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at_ms>${NOW}`
    const fenceBinds=[f.instanceId,claim.owner,claim.token,f.revision]
    let childInserts:Statement[]=[]
    if(children.length>0){
      const state=await this.db.prepare("SELECT depth,root_id,(SELECT COUNT(*) FROM framework_workflows WHERE parent_id=?) AS n FROM framework_workflows WHERE id=?").bind(f.instanceId,f.instanceId).first<{depth:number;root_id:string|null;n:number}>()
      if(state===null)return false
      const parentDepth=Number(state.depth),existing=Number(state.n),rootId=state.root_id??f.instanceId
      const tree=await this.db.prepare("SELECT COUNT(*) AS n FROM framework_workflows WHERE root_id=?").bind(rootId).first<{n:number}>()
      const treeDescendants=Number(tree?.n??0)
      for(const plan of children)assertWorkflowChildPlanAdmissible(plan,{parentId:f.instanceId,parentDepth,existingChildren:existing,planned:children.length,treeDescendants})
      childInserts=children.map(plan=>{const trace=encodeStoredTraceContext(plan.traceContext,plan.authority);return this.db.prepare(`INSERT INTO framework_workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,authority,parent_id,child_key,depth,root_id,settle_pending_at_ms,created_at_ms,updated_at_ms${trace===null?"":",trace_context"}) SELECT ?,?,?,?,'pending',?,?,?,?,?,CASE WHEN (SELECT COUNT(*) FROM framework_workflows WHERE root_id=?)+1>? THEN abs(-9223372036854775808) ELSE ? END,?,${NOW},${NOW},${NOW}${trace===null?"":",?"} WHERE changes()=1`).bind(plan.childId,plan.workflowType,plan.workflowVersion,JSON.stringify(plan.executionScope),plan.initialStep,JSON.stringify(plan.variables),encodeStartAuthority(plan),f.instanceId,plan.key,rootId,plan.limits.maxTreeSize,parentDepth+1,rootId,...(trace===null?[]:[trace]))})
    }
    const common=[next.workflowVersion,next.currentStep,JSON.stringify(next.variables),JSON.stringify(next.compensationStack),next.waitingSignal,next.outcome,encodeWorkflowFailure(next.failure)] as const
    if(!isWorkflowSignalWait(next)){
      // Completing with a child that has not ended changes nothing (the fenced update carries the guard); the read after the batch tells that apart from a lost fence.
      const completing=next.status==="succeeded"
      const update=this.db.prepare(`UPDATE framework_workflows SET workflow_version=?,status=?,current_step=?,variables=?,step_attempt=?,compensation_stack=?,waiting_signal=?,wake_at_ms=?,outcome=?,failure=?,resume_signal_id=?,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at_ms=NULL,updated_at_ms=${NOW} WHERE ${fenced}${completing?` AND NOT EXISTS (SELECT 1 FROM framework_workflows WHERE parent_id=? AND status NOT IN ${ENDED_SQL})`:""}`).bind(next.workflowVersion,next.status,next.currentStep,JSON.stringify(next.variables),next.stepAttempt,JSON.stringify(next.compensationStack),next.waitingSignal,next.wakeAt?.getTime()??null,next.outcome,encodeWorkflowFailure(next.failure),next.resumeSignalId??null,...fenceBinds,...(completing?[f.instanceId]:[]))
      const closedReason=workflowSignalClosedReason(next.status)
      if(childInserts.length>0) return (await this.runChildBatch([update,...childInserts]))[0]?.meta?.changes===1
      const close=closedReason===null?[]:[this.closePendingSignals(f.instanceId,closedReason)]
      const cascade=CASCADING.has(next.status)?this.cascadeStatements(f.instanceId):[]
      if(close.length===0&&cascade.length===0) return (await update.run()).meta?.changes===1
      // An instance that ends takes its pending receipts with it, in the same batch: the close runs only when the fenced update changed the row (`changes()`),
      // and D1 runs a batch as one transaction, so a delivery is either stored before it (and closed here) or finds the instance terminal and stores nothing.
      // The cascade cancels the live descendants of an instance whose work ended; it is guarded by the instance's own state, not by the update.
      const results=await this.db.batch([update,...close,...cascade])
      if(results[0]?.meta?.changes===1) return true
      if(completing) await this.assertNotRefusedForLiveChildren(f,fenced,fenceBinds)
      return false
    }
    const consume=this.db.prepare(`UPDATE framework_workflow_signals SET consumed_at_ms=${NOW},consumed_revision=? WHERE seq=(SELECT seq FROM framework_workflow_signals WHERE instance_id=? AND name=? AND consumed_at_ms IS NULL AND closed_at_ms IS NULL ORDER BY seq LIMIT 1) AND EXISTS (SELECT 1 FROM framework_workflows WHERE ${fenced})`).bind(f.revision+1,f.instanceId,next.waitingSignal,...fenceBinds)
    const resumed=`(SELECT id FROM framework_workflow_signals WHERE instance_id=? AND name=? AND consumed_revision=?)`
    const resumeBinds=[f.instanceId,next.waitingSignal,f.revision+1]
    const update=this.db.prepare(`UPDATE framework_workflows SET workflow_version=?,status=CASE WHEN ${resumed} IS NOT NULL THEN 'pending' ELSE ? END,current_step=?,variables=?,step_attempt=CASE WHEN ${resumed} IS NOT NULL THEN 0 ELSE ? END,compensation_stack=?,waiting_signal=?,wake_at_ms=CASE WHEN ${resumed} IS NOT NULL THEN NULL ELSE ? END,outcome=?,failure=?,resume_signal_id=${resumed},revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at_ms=NULL,updated_at_ms=${NOW} WHERE ${fenced}`).bind(common[0],...resumeBinds,next.status,common[1],common[2],...resumeBinds,next.stepAttempt,common[3],common[4],...resumeBinds,next.wakeAt?.getTime()??null,common[5],common[6],...resumeBinds,...fenceBinds)
    const restore=this.db.prepare(`UPDATE framework_workflow_signals SET consumed_at_ms=NULL,consumed_revision=NULL WHERE changes()=0 AND instance_id=? AND consumed_revision=? AND EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND revision=?)`).bind(f.instanceId,f.revision+1,f.instanceId,f.revision)
    // `restore` guards on `changes()=0`: with children, the last insert changed 0 rows exactly when the update did (the chain stops at a refused fence).
    const results=await this.runChildBatch([consume,update,...childInserts,restore])
    return results[1]?.meta?.changes===1
  }
  /** After a completing commit changed nothing: a still-valid fence with a child that has not ended is the refusal CHILD_LIVE_AT_COMPLETION; otherwise the fence was lost and the caller returns false. */
  private async assertNotRefusedForLiveChildren(f:WorkflowFence,fenced:string,fenceBinds:readonly unknown[]):Promise<void>{
    const row=await this.db.prepare(`SELECT (SELECT COUNT(*) FROM framework_workflows WHERE parent_id=? AND status NOT IN ${ENDED_SQL}) AS live FROM framework_workflows WHERE ${fenced}`).bind(f.instanceId,...fenceBinds).first<{live:number}>()
    if(row!==null)assertNoLiveChildrenAtCompletion(f.instanceId,Number(row.live))
  }
  /** Runs a batch that may insert children, naming a duplicate child key as such. */
  private async runChildBatch(statements:Statement[]):Promise<D1Result[]>{
    try{return await this.db.batch(statements)}catch(error){
      if(error instanceof Error&&/UNIQUE constraint failed/i.test(error.message))throw new WorkflowChildError("A child key already exists for this parent, and a parent starts each child key only once. Fix: use a different child key, or reuse the child that already exists instead of starting it again.","CHILD_KEY_DUPLICATE")
      // The insert guard of the tree limit overflows an integer on purpose: a failing statement is what aborts the whole batch, and the parent update with it.
      if(error instanceof Error&&/integer overflow/i.test(error.message))throw new WorkflowChildError("The child workflow tree would exceed its size limit, so the parent commit was rolled back. Fix: start fewer descendants in this tree, or raise maxTreeSize on the child plan.","CHILD_TREE_LIMIT_EXCEEDED")
      throw error
    }
  }
  /** Cancels every live descendant of `rootId` (any depth) while the root is in a status that ends its work, then closes the receipts of those that ended. State-conditional, so safe to run again. */
  private cascadeStatements(rootId:string):Statement[]{
    const rootEnded=`EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND status IN ${CASCADING_SQL})`
    return [
      this.db.prepare(`${DESCENDANTS} UPDATE framework_workflows SET ${CANCEL_SET} WHERE id IN (SELECT id FROM d) AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating') AND ${rootEnded}`).bind(rootId,rootId),
      this.db.prepare(`${DESCENDANTS} UPDATE framework_workflow_signals SET closed_at_ms=${NOW},closed_reason='cancelled' WHERE consumed_at_ms IS NULL AND closed_at_ms IS NULL AND instance_id IN (SELECT id FROM d WHERE id IN (SELECT id FROM framework_workflows WHERE status='cancelled')) AND ${rootEnded}`).bind(rootId,rootId),
    ]
  }
  /**
   * Records a signal receipt in one atomic batch of state-conditional statements: (1) insert, only for an existing,
   * non-terminal instance and an unused id, with `seq = MAX(seq)+1` (D1 serializes writes, so the order is the commit
   * order); (2) when the instance is waiting for the name, consume the oldest pending receipt of the name at
   * `revision + 1`; (3) wake the instance with that receipt. Statements 2 and 3 run only if the previous one changed a
   * row. When nothing was inserted, a read tells an unknown/terminal instance from a duplicate id.
   */
  async deliverSignal(signal:WorkflowSignalDelivery):Promise<{delivered:boolean;duplicate:boolean}>{
    assertWorkflowSignalDeliverable(signal)
    const global=resolveWorkflowSignalDedupe(signal.dedupe)==="global"?1:0
    const waiting=`status='waiting' AND wake_at_ms IS NULL AND waiting_signal=?`
    const insert=this.db.prepare(`INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) SELECT ?,?,?,?,${NOW},(SELECT COALESCE(MAX(seq),0)+1 FROM framework_workflow_signals) WHERE EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND status NOT IN ${TERMINAL}) AND NOT EXISTS (SELECT 1 FROM framework_workflow_signals WHERE id=? AND (?=1 OR instance_id=?))`).bind(signal.id,signal.instanceId,signal.name,JSON.stringify(signal.payload),signal.instanceId,signal.id,global,signal.instanceId)
    const consume=this.db.prepare(`UPDATE framework_workflow_signals SET consumed_at_ms=${NOW},consumed_revision=(SELECT revision+1 FROM framework_workflows WHERE id=?) WHERE changes()=1 AND EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND ${waiting}) AND seq=(SELECT seq FROM framework_workflow_signals WHERE instance_id=? AND name=? AND consumed_at_ms IS NULL AND closed_at_ms IS NULL ORDER BY seq LIMIT 1)`).bind(signal.instanceId,signal.instanceId,signal.name,signal.instanceId,signal.name)
    const wake=this.db.prepare(`UPDATE framework_workflows SET status='pending',wake_at_ms=NULL,step_attempt=0,resume_signal_id=(SELECT id FROM framework_workflow_signals WHERE instance_id=framework_workflows.id AND name=? AND consumed_revision=framework_workflows.revision+1),revision=revision+1,updated_at_ms=${NOW} WHERE changes()=1 AND id=? AND ${waiting}`).bind(signal.name,signal.instanceId,signal.name)
    const [result]=await this.db.batch([insert,consume,wake])
    if(result?.meta?.changes===1) return {delivered:true,duplicate:false}
    const state=await this.db.prepare("SELECT (SELECT 1 FROM framework_workflows WHERE id=?) AS instance,(SELECT 1 FROM framework_workflow_signals WHERE id=? AND (?=1 OR instance_id=?)) AS stored").bind(signal.instanceId,signal.id,global,signal.instanceId).first<{instance:number|null;stored:number|null}>()
    return {delivered:false,duplicate:state?.instance!=null&&state.stored!=null}
  }
  /** Closes the pending receipts of an instance that just ended; runs only when the statement before it changed a row (`changes()`) and, for a cancellation, only when that row is now `cancelled`. */
  private closePendingSignals(instanceId:string,reason:string){ return this.db.prepare(`UPDATE framework_workflow_signals SET closed_at_ms=${NOW},closed_reason=? WHERE changes()=1 AND instance_id=? AND consumed_at_ms IS NULL AND closed_at_ms IS NULL AND EXISTS (SELECT 1 FROM framework_workflows WHERE id=? AND status IN ${TERMINAL})`).bind(reason,instanceId,instanceId) }
  async cancel(id:string):Promise<boolean>{ const update=this.db.prepare(`UPDATE framework_workflows SET ${CANCEL_SET} WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating')`).bind(id)
    // One batch: an instance with nothing to compensate is cancelled at once and its pending receipts are closed with it; one that compensates first stays open.
    // Its running children, at any depth, are cancelled by the same batch: the cancellation is durable.
    const results=await this.db.batch([update,this.closePendingSignals(id,"cancelled"),...this.cascadeStatements(id)]); return results[0]?.meta?.changes===1 }
  /** Ended children whose result is not delivered yet, oldest first (`WorkflowChildStore`). */
  async listUnsettledChildren(limit:number):Promise<readonly WorkflowInstance[]>{const result=await this.db.prepare(`SELECT * FROM framework_workflows WHERE settle_pending_at_ms IS NOT NULL AND status IN ${TERMINAL} ORDER BY settle_pending_at_ms,id LIMIT ?`).bind(limit).all();return (result.results??[]).map(decode)}
  /** Idempotent; only an ended child is marked, and nothing else about the row (its revision included) changes. */
  async markChildSettled(childId:string):Promise<void>{await this.db.prepare(`UPDATE framework_workflows SET settle_pending_at_ms=NULL WHERE id=? AND settle_pending_at_ms IS NOT NULL AND status IN ${TERMINAL}`).bind(childId).run()}
  async listChildren(parentId:string,limit:number):Promise<readonly WorkflowInstance[]>{const result=await this.db.prepare("SELECT * FROM framework_workflows WHERE parent_id=? ORDER BY child_key LIMIT ?").bind(parentId,limit).all();return (result.results??[]).map(decode)}
  /**
   * Deletes settled receipts older than `olderThanMs` by the database clock: closed receipts (the instance ended), then consumed ones the
   * instance no longer names as the receipt of its current step. Two bounded statements share the limit; each is one atomic statement, and D1 serializes writes.
   */
  async prune(request:WorkflowSignalPruneRequest):Promise<WorkflowSignalPruneResult>{
    const {olderThanMs,limit}=validateWorkflowSignalPrune(request)
    const statement=(column:string,extra:string)=>`DELETE FROM framework_workflow_signals WHERE seq IN (SELECT s.seq FROM framework_workflow_signals s WHERE s.${column}<${NOW}-?${extra} AND ${notHeld(D1_HOLD_TABLES,{tenant:"(SELECT json_extract(hw.execution_scope,'$.tenantId') FROM framework_workflows hw WHERE hw.id=s.instance_id)"})} ORDER BY s.${column},s.seq LIMIT ?)`
    const unreferenced=" AND NOT EXISTS (SELECT 1 FROM framework_workflows w WHERE w.id=s.instance_id AND w.resume_signal_id=s.id)"
    const closed=(await this.db.prepare(statement("closed_at_ms","")).bind(olderThanMs,limit).run()).meta?.changes??0
    const consumed=closed>=limit?0:(await this.db.prepare(statement("consumed_at_ms",unreferenced)).bind(olderThanMs,limit-closed).run()).meta?.changes??0
    return {deleted:closed+consumed}
  }
  /**
   * Deletes finished instances last updated more than `olderThanMs` ago by the database clock, with their signal receipts, in one atomic batch: an instance is
   * prunable when it is finished, no instance names it as parent, and its parent (if any) is finished or gone, so a tree goes from the leaves up. Both statements
   * select the same instances (the selection does not depend on the receipts), and D1 serializes writes, so the batch cannot delete receipts of an instance it keeps.
   */
  async pruneInstances(request:WorkflowInstancePruneRequest):Promise<WorkflowInstancePruneResult>{
    const {olderThanMs,limit}=validateWorkflowInstancePrune(request)
    const finished=WORKFLOW_PRUNABLE_STATUSES.map(status=>`'${status}'`).join(",")
    // One ordered, limited read per finished status, each walking `(status, updated_at_ms)` in order and stopping after `limit` rows, then the oldest `limit`
    // of them: a batch reads about `limit` rows however large the prunable backlog is (one sort across the statuses would read all of it, and D1 bills by rows read).
    // A root has no parent, so its parent check finds no row and passes.
    const branch=(status:string)=>`SELECT id,updated_at_ms FROM (SELECT w.id,w.updated_at_ms FROM framework_workflows w WHERE ${notHeld(D1_HOLD_TABLES,{tenant:"json_extract(w.execution_scope,'$.tenantId')"})} AND w.status='${status}' AND w.updated_at_ms<${NOW}-? AND NOT EXISTS (SELECT 1 FROM framework_workflows c WHERE c.parent_id=w.id) AND NOT EXISTS (SELECT 1 FROM framework_workflows p WHERE p.id=w.parent_id AND p.status NOT IN (${finished})) ORDER BY w.updated_at_ms,w.id LIMIT ?)`
    const picked=`SELECT id FROM (${WORKFLOW_PRUNABLE_STATUSES.map(branch).join(" UNION ALL ")}) ORDER BY updated_at_ms,id LIMIT ?`
    const bound=[...WORKFLOW_PRUNABLE_STATUSES.flatMap(()=>[olderThanMs,limit]),limit]
    const results=await this.db.batch([
      this.db.prepare(`DELETE FROM framework_workflow_signals WHERE instance_id IN (${picked})`).bind(...bound),
      this.db.prepare(`DELETE FROM framework_workflows WHERE id IN (${picked})`).bind(...bound),
    ])
    return {deleted:results[1]?.meta?.changes??0}
  }
  /** The latest receipt of this name by delivery order, pending or consumed (name-based lookup; see `getSignalById`). */
  async getSignal(instanceId:string,name:string):Promise<WorkflowSignal|null>{ return decodeSignal(await this.db.prepare("SELECT id,instance_id,name,payload,delivered_at_ms FROM framework_workflow_signals WHERE instance_id=? AND name=? ORDER BY seq DESC LIMIT 1").bind(instanceId,name).first()) }
  /** The receipt with this id for this instance, pending or consumed. */
  async getSignalById(instanceId:string,signalId:string):Promise<WorkflowSignal|null>{ return decodeSignal(await this.db.prepare("SELECT id,instance_id,name,payload,delivered_at_ms FROM framework_workflow_signals WHERE instance_id=? AND id=?").bind(instanceId,signalId).first()) }

  static { explainMissingDomain(this.prototype, "d1") }
}
