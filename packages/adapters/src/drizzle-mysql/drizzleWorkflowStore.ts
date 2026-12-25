import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { assertQueueStatsLimit, summarizeQueue, type QueueStats } from "@xonava/core/execution"
import { decodeStoredTraceContext,encodeStoredTraceContext } from "@xonava/core/telemetry"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import { validateWorkflowList, retryWorkflowCompensation, WorkflowStateError, assertIssuedWorkflowMigrationPlan, WORKFLOW_MIGRATABLE_STATUSES, type ListWorkflowsArgs, type WorkflowAdminPort, type WorkflowMigrationPlan, type WorkflowPage } from "@xonava/core/workflow"
import { pageFromRows } from "@xonava/core/domain"
import { encodeStartAuthority, assertStartableWorkflowId, assertWorkflowSignalDeliverable, assertNoLiveChildrenAtCompletion, assertWorkflowChildPlanAdmissible, WorkflowChildError, type WorkflowChildStartPlan, type WorkflowChildStore } from "@xonava/core/workflow"
import {createFencingToken,fencingResource} from "@xonava/core/domain"
import {coveringFence} from "../drizzle-shared/fencing"
import { AUTHORITY_GAP_PROBE_LIMIT, readStoredAuthority } from "../drizzle-shared/executionAuthority"
import type {Pool,PoolConnection,RowDataPacket,ResultSetHeader} from "mysql2/promise"
import {uuidv7} from "uuidv7"
import { TimeoutError } from "@xonava/core/domain"
import type { StartWorkflowInput, WorkflowFence, WorkflowStore } from "@xonava/core/workflow"
import type {WorkflowClaim,WorkflowInstance,WorkflowSignal,WorkflowSignalDelivery} from "@xonava/core/workflow"
import {assertWorkflowDurableValue,isWorkflowSignalWait,resolveWorkflowSignalDedupe,validateWorkflowInstancePrune,validateWorkflowSignalPrune,WORKFLOW_PRUNABLE_STATUSES,workflowSignalClosedReason} from "@xonava/core/workflow"
import type {WorkflowInstancePruneRequest,WorkflowInstancePruneResult,WorkflowInstanceRetentionPort,WorkflowSignalPruneRequest,WorkflowSignalPruneResult,WorkflowSignalRetentionPort} from "@xonava/core/workflow"
import {isMySqlDeadlock,retryOnMySqlDeadlock} from "./mysqlUtils"
import {resolveMySqlTables,type MySqlTableOptions} from "./mysqlIdentifiers"
import {decodeWorkflowFailure,encodeWorkflowFailure} from "../drizzle-shared/workflowFailureCodec"

type Row=RowDataPacket&Record<string,unknown>
const json=<T>(value:unknown):T=>typeof value==="string"?JSON.parse(value) as T:value as T
const decode=(row:Row):WorkflowInstance=>({id:String(row.id),workflowType:String(row.workflow_type),workflowVersion:Number(row.workflow_version),executionScope:json(row.execution_scope),status:row.status as WorkflowInstance["status"],currentStep:String(row.current_step),variables:json(row.variables),stepAttempt:Number(row.step_attempt),compensationStack:json(row.compensation_stack),waitingSignal:row.waiting_signal==null?null:String(row.waiting_signal),wakeAt:row.wake_at==null?null:new Date(row.wake_at as string),outcome:row.outcome==null?null:row.outcome as WorkflowInstance["outcome"],revision:Number(row.revision),resumeSignalId:row.resume_signal_id==null?null:String(row.resume_signal_id),failure:decodeWorkflowFailure(row.failure),authority:readStoredAuthority(row.authority),...(row.trace_context==null?{}:{traceContext:decodeStoredTraceContext(row.trace_context)}),parentId:row.parent_id==null?null:String(row.parent_id),childKey:row.child_key==null?null:String(row.child_key),depth:Number(row.depth??0),leaseOwner:row.lease_owner==null?null:String(row.lease_owner),claimToken:row.claim_token==null?null:String(row.claim_token),leaseExpiresAt:row.lease_expires_at==null?null:new Date(row.lease_expires_at as string),createdAt:new Date(row.created_at as string),updatedAt:new Date(row.updated_at as string)})

const TERMINAL_STATUSES=new Set(["succeeded","failed","cancelled","compensation_failed"])
/** Statuses that end the work of a parent's live children: they are cancelled in the same transaction (docs/spec/workflow.md, "Child workflows"). */
const CASCADING_STATUSES=new Set(["compensating","failed","cancelled","compensation_failed"])
const MAX_CASCADE_LEVELS=64
/** The cancellation transition of one row: compensate first when anything was done, else cancelled at once. Used for a root and for every cascaded descendant. */
const CANCEL_SET="status=IF(JSON_LENGTH(compensation_stack)>0,'compensating','cancelled'),outcome=IF(JSON_LENGTH(compensation_stack)>0,NULL,'cancelled'),failure=JSON_OBJECT('code','CANCELLED','message','Workflow was cancelled','step',current_step,'phase','execute','attempt',step_attempt,'at',DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ')),step_attempt=0,waiting_signal=NULL,resume_signal_id=NULL,wake_at=NULL,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3)"
const decodeSignal=(row:Row|undefined):WorkflowSignal|null=>{if(!row)return null;const payload=json<unknown>(row.payload);if(!payload||typeof payload!=="object"||Array.isArray(payload))return null;return {id:String(row.id),instanceId:String(row.instance_id),name:String(row.name),payload:payload as Record<string,unknown>,deliveredAt:new Date(row.delivered_at as string)}}

/** Production table names; override per deployment through the store options. */
export const MYSQL_WORKFLOW_STORE_TABLES=Object.freeze({workflows:"workflows",workflowSignals:"workflow_signals"})
export type DrizzleMySqlWorkflowStoreOptions=MySqlTableOptions<keyof typeof MYSQL_WORKFLOW_STORE_TABLES>

const PRUNE_DEADLOCK_RETRIES=5

/*
 * Pending-receipt locking reads order by `consumed_at,closed_at,seq` (every candidate has both NULL, so this is the delivery order) to match the
 * column order of workflow_signals_pending_idx (instance_id, name, consumed_at, closed_at, seq). Since migration 0009 dropped the primary key, InnoDB
 * clusters the table on the seq unique key, and a plain `ORDER BY seq LIMIT 1 FOR UPDATE` could be planned as a filtered scan of that clustered
 * index. A locking scan locks every row it passes, including other instances' receipts, so deliveries and wait commits of different instances
 * deadlocked (error 1213) or queued behind each other. Ordering by the index's own column order keeps the lock to this instance's pending receipts
 * without an index hint (a hint would break renamed tables, whose index names are not derived from the table name).
 */
/** The columns a committed step writes (11 parameters, in this order), shared by the transactional and the single-statement commit. */
const COMMIT_SET="workflow_version=?,status=?,current_step=?,variables=?,step_attempt=?,compensation_stack=?,waiting_signal=?,wake_at=?,outcome=?,failure=?,resume_signal_id=?,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3)"
export class DrizzleMySqlWorkflowStore implements WorkflowStore,WorkflowChildStore,WorkflowSignalRetentionPort,WorkflowInstanceRetentionPort,WorkflowAdminPort{
  readonly supportsChildWorkflows=true as const
  private readonly database:string|undefined
  private readonly t:Readonly<Record<keyof typeof MYSQL_WORKFLOW_STORE_TABLES,string>>
  constructor(private readonly pool:Pick<Pool,"query"|"getConnection">,options:DrizzleMySqlWorkflowStoreOptions={}){this.t=resolveMySqlTables(MYSQL_WORKFLOW_STORE_TABLES,options);this.database=options.database}
  async start(input:StartWorkflowInput){assertStartableWorkflowId(input.id);assertWorkflowDurableValue(input.variables);const authority=encodeStartAuthority(input);const trace=encodeStoredTraceContext(input.traceContext,input.authority);await this.pool.query(`INSERT INTO ${this.t.workflows}(id,workflow_type,workflow_version,execution_scope,status,current_step,variables,compensation_stack${authority===null?"":",authority"}${trace===null?"":",trace_context"}) VALUES(?,?,?,?,'pending',?,?,JSON_ARRAY()${authority===null?"":",?"}${trace===null?"":",?"})`,[input.id,input.workflowType,input.workflowVersion,JSON.stringify(input.executionScope),input.initialStep,JSON.stringify(input.variables),...(authority===null?[]:[authority]),...(trace===null?[]:[trace])]);return (await this.get(input.id))!}
  /** Ascending instance id inside the optional status, type and exact execution scope filters; see WorkflowAdminPort. */
  async list(args:ListWorkflowsArgs):Promise<WorkflowPage>{const page=validateWorkflowList(args);const where:string[]=[];const values:unknown[]=[];if(page.status!==undefined){where.push("status=?");values.push(page.status)}if(page.workflowType!==undefined){where.push("workflow_type=?");values.push(page.workflowType)}if(page.workflowVersion!==undefined){where.push("workflow_version=?");values.push(page.workflowVersion)}if(page.scope!==undefined){where.push(`JSON_UNQUOTE(JSON_EXTRACT(execution_scope,'$.kind'))=? AND JSON_UNQUOTE(JSON_EXTRACT(execution_scope,'$.${page.scope.field}'))=?`);values.push(page.scope.kind,page.scope.value)}if(page.cursor!==undefined){where.push("id>?");values.push(page.cursor)}values.push(page.limit+1);const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.workflows}${where.length?` WHERE ${where.join(" AND ")}`:""} ORDER BY id LIMIT ?`,values);const {items,nextCursor}=pageFromRows(rows.map(decode),page.limit,(instance)=>instance.id);return {instances:items,nextCursor}}
  /** Compare-and-set on the status and revision read: a concurrent change makes it not applied. A terminal instance holds no lease. */
  async reopenCompensation(instanceId:string,now:Date=new Date()):Promise<boolean>{const current=await this.get(instanceId);if(!current)return false;let next:WorkflowInstance;try{next=retryWorkflowCompensation(current,now)}catch(error){if(error instanceof WorkflowStateError)return false;throw error}const [changed]=await this.pool.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET status=?,outcome=?,step_attempt=?,wake_at=?,revision=?,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND status='compensation_failed' AND revision=?`,[next.status,next.outcome,next.stepAttempt,next.wakeAt,next.revision,instanceId,current.revision]);return changed.affectedRows===1}
  /** Applies a migration plan issued by core in one compare-and-set on the revision, version, type and status it was read at and on the lease being free (by the database clock); see `WorkflowAdminPort.migrateVersion`. */
  async migrateVersion(plan:WorkflowMigrationPlan):Promise<boolean>{assertIssuedWorkflowMigrationPlan(plan);const [changed]=await this.pool.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET workflow_version=?,variables=?,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND workflow_type=? AND workflow_version=? AND revision=? AND status IN (${WORKFLOW_MIGRATABLE_STATUSES.map(()=>"?").join(",")}) AND (lease_expires_at IS NULL OR lease_expires_at<=UTC_TIMESTAMP(3))`,[plan.toVersion,JSON.stringify(plan.variables),plan.instanceId,plan.workflowType,plan.fromVersion,plan.expectedRevision,...WORKFLOW_MIGRATABLE_STATUSES]);return changed.affectedRows===1}
  async get(id:string){const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.workflows} WHERE id=?`,[id]);return rows[0]?decode(rows[0]):null}
  async queueStats(args:{limit:number}):Promise<QueueStats>{
    assertQueueStatsLimit(args.limit)
    const free="(lease_expires_at IS NULL OR lease_expires_at<=UTC_TIMESTAMP(3))"
    const reads=await Promise.all([["updated_at","status='pending'","updated_at"],["wake_at","status='waiting' AND wake_at<=UTC_TIMESTAMP(3)","wake_at"],["COALESCE(wake_at,updated_at)","status='compensating' AND (wake_at IS NULL OR wake_at<=UTC_TIMESTAMP(3))","wake_at"]]
      .map(([due,where,order])=>this.pool.query<Row[]>(`SELECT ${due} AS due FROM ${this.t.workflows} WHERE ${where} AND ${free} ORDER BY ${order} LIMIT ?`,[args.limit])))
    return summarizeQueue(reads.flatMap(([rows])=>rows.map((row)=>new Date(row.due as string|Date))),args.limit)
  }
  async countWithoutAuthority():Promise<number>{const [rows]=await this.pool.query<Row[]>(`SELECT COUNT(*) AS waiting FROM (SELECT 1 FROM ${this.t.workflows} WHERE authority IS NULL AND status NOT IN ('succeeded','failed','cancelled','compensation_failed') LIMIT ${AUTHORITY_GAP_PROBE_LIMIT}) AS authority_gap`);return Number(rows[0]?.waiting??0)}
  /** The claim transaction rolls back whole on a deadlock, so it is retried: the due-poll keys make concurrent claims lock index entries in different orders. */
  async claimDue(args:{workerId:string;limit:number;leaseDurationMs:number;now?:Date;requireAuthority?:boolean}):Promise<readonly WorkflowClaim[]>{return retryOnMySqlDeadlock(()=>this.claimDueOnce(args),PRUNE_DEADLOCK_RETRIES)}
  private async claimDueOnce(args:{workerId:string;limit:number;leaseDurationMs:number;now?:Date;requireAuthority?:boolean}):Promise<readonly WorkflowClaim[]>{if(!Number.isSafeInteger(args.limit)||args.limit<=0||!Number.isFinite(args.leaseDurationMs)||args.leaseDurationMs<0)return [];const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [rows]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE (status='pending' OR (status='compensating' AND (wake_at IS NULL OR wake_at<=UTC_TIMESTAMP(3))) OR (status='waiting' AND wake_at IS NOT NULL AND wake_at<=UTC_TIMESTAMP(3))) AND (lease_expires_at IS NULL OR lease_expires_at<=UTC_TIMESTAMP(3))${args.requireAuthority===true?" AND authority IS NOT NULL":""} ORDER BY updated_at LIMIT ? FOR UPDATE SKIP LOCKED`,[args.limit]);const claimed:WorkflowClaim[]=[];for(const row of rows){const token=uuidv7();await connection.query(`UPDATE ${this.t.workflows} SET status=IF(status='waiting','pending',status),lease_owner=?,claim_token=?,lease_expires_at=TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3)),step_attempt=step_attempt+1,revision=revision+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?`,[args.workerId,token,args.leaseDurationMs,row.id]);const [fresh]=await connection.query<Row[]>(`SELECT * FROM ${this.t.workflows} WHERE id=?`,[row.id]);{const instance=decode(fresh[0]!);claimed.push({instance,fence:createFencingToken(fencingResource("workflow",instance.id),args.workerId,token)})}}await connection.commit();return claimed}catch(error){await connection.rollback();throw error}finally{connection.release()}}
  async assertLease(fence:WorkflowFence){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;const [rows]=await this.pool.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3)`,[fence.instanceId,claim.owner,claim.token,fence.revision]);return rows.length===1}
  async renewLease(fence:WorkflowFence,extendByMs:number){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;if(!Number.isFinite(extendByMs)||extendByMs<=0)return false;const [result]=await this.pool.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET lease_expires_at=GREATEST(lease_expires_at,TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3))) WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3)`,[extendByMs,fence.instanceId,claim.owner,claim.token,fence.revision]);return result.affectedRows===1}
  /**
   * Fenced transition. Every read is a locking read: under REPEATABLE READ a plain read would use the transaction's
   * snapshot and could miss a delivery that committed while this commit waited for the row lock. The workflow row is
   * locked first (fence in the predicate); for a signal wait the oldest pending receipt of the awaited name is then
   * locked and consumed in the same transaction. Deliveries lock the same row first, so they serialize with this commit.
   */
  async commit(fence:WorkflowFence,next:WorkflowInstance){return this.commitWithChildren(fence,next,[])}
  /**
   * `commit`, and the children the step started: inserted in this transaction, after the fence is verified (a refused fence starts none) and admitted
   * under the parent's row lock against its stored depth and child count, so concurrent commits of one parent cannot both fit under a limit. A refused
   * plan throws `WorkflowChildError` and the whole transaction rolls back. When the committed status ends the parent's work (compensating, failed,
   * cancelled, compensation_failed) its live descendants are cancelled in the same transaction.
   */
  async commitWithChildren(fence:WorkflowFence,next:WorkflowInstance,children:readonly WorkflowChildStartPlan[]){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;
    // A step that starts no child, waits for no signal and does not end the instance needs no lock, no read and no transaction: the one UPDATE carries the whole fence (owner, token, revision, a live lease).
    if(children.length===0&&!isWorkflowSignalWait(next)&&next.status!=="succeeded"&&workflowSignalClosedReason(next.status)===null&&!CASCADING_STATUSES.has(next.status)){const [result]=await this.pool.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET ${COMMIT_SET} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3)`,[next.workflowVersion,next.status,next.currentStep,JSON.stringify(next.variables),next.stepAttempt,JSON.stringify(next.compensationStack),next.waitingSignal,next.wakeAt,next.outcome,encodeWorkflowFailure(next.failure),next.resumeSignalId??null,fence.instanceId,claim.owner,claim.token,fence.revision]);return result.affectedRows===1}
    const connection=await this.pool.getConnection();try{await connection.beginTransaction();let rootId:string|null=null;if(children.length>0)rootId=await this.lockRoot(connection,fence.instanceId);const [locked]=await connection.query<Row[]>(`SELECT id,depth FROM ${this.t.workflows} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,[fence.instanceId,claim.owner,claim.token,fence.revision]);if(locked.length!==1){await connection.rollback();return false}if(next.status==="succeeded"){const [live]=await connection.query<Row[]>(`SELECT COUNT(*) AS n FROM ${this.t.workflows} WHERE parent_id=? AND status NOT IN ('succeeded','failed','cancelled','compensation_failed')`,[fence.instanceId]);assertNoLiveChildrenAtCompletion(fence.instanceId,Number(live[0]!.n))}if(children.length>0)await this.insertChildren(connection,fence.instanceId,Number(locked[0]!.depth),rootId??fence.instanceId,children);let buffered:string|null=null;if(isWorkflowSignalWait(next)){const [pending]=await connection.query<Row[]>(`SELECT id,seq FROM ${this.t.workflowSignals} WHERE instance_id=? AND name=? AND consumed_at IS NULL AND closed_at IS NULL ORDER BY consumed_at,closed_at,seq LIMIT 1 FOR UPDATE`,[fence.instanceId,next.waitingSignal]);if(pending[0]){buffered=String(pending[0].id);await connection.query(`UPDATE ${this.t.workflowSignals} SET consumed_at=UTC_TIMESTAMP(3),consumed_revision=? WHERE seq=?`,[fence.revision+1,pending[0].seq])}}
    // A consumed receipt stores the resumed shape (resumeWorkflowFromBufferedSignal): pending, attempt 0, no timer, resume receipt set.
    await connection.query(`UPDATE ${this.t.workflows} SET ${COMMIT_SET} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=?`,[next.workflowVersion,buffered?"pending":next.status,next.currentStep,JSON.stringify(next.variables),buffered?0:next.stepAttempt,JSON.stringify(next.compensationStack),next.waitingSignal,buffered?null:next.wakeAt,next.outcome,encodeWorkflowFailure(next.failure),buffered??next.resumeSignalId??null,fence.instanceId,claim.owner,claim.token,fence.revision]);
    // An instance that ends takes its pending receipts with it, in this transaction: the instance row is locked, so a delivery either committed before (and is closed here) or runs after this commit and finds the instance terminal (and stores nothing).
    const closedReason=workflowSignalClosedReason(next.status);if(closedReason!==null)await this.closePendingSignals(connection,[fence.instanceId],closedReason);if(CASCADING_STATUSES.has(next.status))await this.cancelDescendants(connection,fence.instanceId);await connection.commit();return true}catch(error){await connection.rollback().catch(()=>undefined);throw error}finally{connection.release()}}
  /** Admits and inserts the plans of one commit. The parent row is locked by the caller, so the count read here cannot move. */
  /**
   * Locks the root row of the tree `id` belongs to and returns its id (null for a root, which the fence lock takes next): root before parent, the order every
   * cascade uses. `root_id` never changes, so the unlocked read is safe; nothing else is read before the locks (a snapshot taken earlier would be stale).
   */
  private async lockRoot(connection:Pick<PoolConnection,"query">,id:string):Promise<string|null>{const [found]=await connection.query<Row[]>(`SELECT root_id FROM ${this.t.workflows} WHERE id=?`,[id]);const rootId=found[0]?.root_id==null?null:String(found[0].root_id);if(rootId!==null)await connection.query(`SELECT id FROM ${this.t.workflows} WHERE id=? FOR UPDATE`,[rootId]);return rootId}
  private async insertChildren(connection:Pick<PoolConnection,"query">,parentId:string,parentDepth:number,rootId:string,children:readonly WorkflowChildStartPlan[]){
    const [counted]=await connection.query<Row[]>(`SELECT COUNT(*) AS n FROM ${this.t.workflows} WHERE parent_id=?`,[parentId]);const existing=Number(counted[0]!.n)
    // The tree's descendant count lives on its root (`tree_size`), read and bumped under the root's row lock: a locking read of the key `root_id` would take gap locks.
    const [tree]=await connection.query<Row[]>(`SELECT tree_size FROM ${this.t.workflows} WHERE id=? FOR UPDATE`,[rootId]);const treeDescendants=Number(tree[0]?.tree_size??0)
    for(const plan of children)assertWorkflowChildPlanAdmissible(plan,{parentId,parentDepth,existingChildren:existing,planned:children.length,treeDescendants})
    if(children.length>0)await connection.query(`UPDATE ${this.t.workflows} SET tree_size=tree_size+? WHERE id=?`,[children.length,rootId])
    if(children.length>0)await connection.query(`UPDATE ${this.t.workflows} SET has_children=1 WHERE id=?`,[parentId])
    for(const plan of children){
      const authority=encodeStartAuthority(plan)
      const trace=encodeStoredTraceContext(plan.traceContext,plan.authority)
      try{await connection.query(`INSERT INTO ${this.t.workflows}(id,workflow_type,workflow_version,execution_scope,status,current_step,variables,compensation_stack,authority,parent_id,child_key,depth,root_id,settle_pending_at${trace===null?"":",trace_context"}) VALUES(?,?,?,?,'pending',?,?,JSON_ARRAY(),?,?,?,?,?,UTC_TIMESTAMP(3)${trace===null?"":",?"})`,[plan.childId,plan.workflowType,plan.workflowVersion,JSON.stringify(plan.executionScope),plan.initialStep,JSON.stringify(plan.variables),authority,parentId,plan.key,parentDepth+1,rootId,...(trace===null?[]:[trace])])}
      catch(error){if((error as {errno?:number}).errno===1062)throw new WorkflowChildError(`Child key ${plan.key} already exists for ${parentId}, and a parent starts each child key only once. Fix: use a different child key, or reuse the child that already exists instead of starting it again.`,"CHILD_KEY_DUPLICATE");throw error}
    }
  }
  /**
   * Cancels every live descendant of `rootId`, level by level, inside the caller's transaction. Each level is a locking read (the latest committed rows,
   * not the transaction's snapshot) taken after its parents were updated, so a child whose commit was in flight has either committed its own children
   * (seen by the next level) or loses its fence to this update. Locks are taken from ancestor to descendant everywhere, never the reverse.
   */
  private async cancelDescendants(connection:Pick<PoolConnection,"query">,rootId:string){
    let frontier=[rootId]
    for(let level=0;frontier.length>0;level++){
      if(level>MAX_CASCADE_LEVELS)throw new WorkflowStateError("Workflow child hierarchy is deeper than any limit allows")
      // Only instances that ever started a child are scanned by parent_id: that locking scan takes gap locks (see 0014), so it must not run for the many that never did. The flags are read under the row locks this cascade holds.
      const [flagged]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE id IN (?) AND has_children=1 ORDER BY id FOR UPDATE`,[frontier])
      if(flagged.length===0)break
      const [kids]=await connection.query<Row[]>(`SELECT id,status FROM ${this.t.workflows} WHERE parent_id IN (?) ORDER BY id FOR UPDATE`,[flagged.map(row=>String(row.id))])
      const live=kids.filter(kid=>!TERMINAL_STATUSES.has(String(kid.status))&&kid.status!=="compensating").map(kid=>String(kid.id))
      if(live.length>0){
        await connection.query(`UPDATE ${this.t.workflows} SET ${CANCEL_SET} WHERE id IN (?) AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating')`,[live])
        const [after]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE id IN (?) AND status='cancelled' FOR UPDATE`,[live])
        if(after.length>0)await this.closePendingSignals(connection,after.map(row=>String(row.id)),"cancelled")
      }
      frontier=kids.map(kid=>String(kid.id))
    }
  }
  /**
   * Records a signal receipt and, when the instance is waiting for that name, consumes the oldest pending receipt of the
   * name and wakes the instance. The instance row is locked FOR UPDATE before anything is inserted, so deliveries and
   * commits of one instance serialize there: the per-instance delivery order (`seq`) is the commit order and a delivery
   * never misses a concurrent wait commit. An unknown or terminal instance stores nothing.
   */
  async deliverSignal(signal:WorkflowSignalDelivery){assertWorkflowSignalDeliverable(signal);const global=resolveWorkflowSignalDedupe(signal.dedupe)==="global";const lockKey=`${this.t.workflowSignals}:${signal.id}`;let locked=false;const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [instance]=await connection.query<Row[]>(`SELECT status,wake_at,waiting_signal,revision FROM ${this.t.workflows} WHERE id=? FOR UPDATE`,[signal.instanceId]);const row=instance[0];if(!row){await connection.rollback();return {delivered:false,duplicate:false}}
    // A receipt id is unique per instance (the unique key), even when this instance is terminal. `dedupe: "global"` widens the check
    // to every instance; concurrent global deliveries of one id serialize on a named lock held until after the commit.
    if(global){const [lock]=await connection.query<Row[]>("SELECT GET_LOCK(CONCAT('xonava:wfsig:',SHA1(?)),10) AS got",[lockKey]);if(Number(lock[0]?.got)!==1)throw new TimeoutError("Could not serialize the global workflow signal delivery",undefined,"lock_timeout");locked=true}
    // The per-instance duplicate is what the insert below detects (its unique key), so it is read first only where the insert is not reached or does not see it: a global check across instances, and a terminal instance (a duplicate there still answers as one).
    const terminal=TERMINAL_STATUSES.has(String(row.status));if(global||terminal){const [existing]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflowSignals} WHERE id=?${global?"":" AND instance_id=?"}`,global?[signal.id]:[signal.id,signal.instanceId]);if(existing.length>0){await connection.rollback();return {delivered:false,duplicate:true}}}
    if(terminal){await connection.rollback();return {delivered:false,duplicate:false}}
    try{await connection.query(`INSERT INTO ${this.t.workflowSignals}(id,instance_id,name,payload) VALUES(?,?,?,?)`,[signal.id,signal.instanceId,signal.name,JSON.stringify(signal.payload)])}catch(error){if((error as {errno?:number}).errno!==1062)throw error;await connection.rollback();return {delivered:false,duplicate:true}}
    if(row.status==="waiting"&&row.wake_at==null&&row.waiting_signal===signal.name){const [pending]=await connection.query<Row[]>(`SELECT id,seq FROM ${this.t.workflowSignals} WHERE instance_id=? AND name=? AND consumed_at IS NULL AND closed_at IS NULL ORDER BY consumed_at,closed_at,seq LIMIT 1 FOR UPDATE`,[signal.instanceId,signal.name]);const oldest=String(pending[0]!.id);await connection.query(`UPDATE ${this.t.workflowSignals} SET consumed_at=UTC_TIMESTAMP(3),consumed_revision=? WHERE seq=?`,[Number(row.revision)+1,pending[0]!.seq]);await connection.query(`UPDATE ${this.t.workflows} SET status='pending',wake_at=NULL,step_attempt=0,resume_signal_id=?,revision=revision+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?`,[oldest,signal.instanceId])}
    await connection.commit();return {delivered:true,duplicate:false}}catch(error){await connection.rollback().catch(()=>undefined);throw error}finally{if(locked)await connection.query("SELECT RELEASE_LOCK(CONCAT('xonava:wfsig:',SHA1(?)))",[lockKey]).catch(()=>undefined);connection.release()}}
  /** Closes the pending receipts of an instance that just ended. Receipts that a delivery committed before this transaction got the instance row lock are visible to this locking write. */
  private async closePendingSignals(connection:Pick<PoolConnection,"query">,instanceIds:readonly string[],reason:string){await connection.query(`UPDATE ${this.t.workflowSignals} SET closed_at=UTC_TIMESTAMP(3),closed_reason=? WHERE instance_id IN (?) AND consumed_at IS NULL AND closed_at IS NULL`,[reason,instanceIds])}
  /** Cancels an instance that is not terminal or compensating; one with nothing to compensate is cancelled at once and its pending receipts are closed in the same transaction. */
  async cancel(id:string){const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [result]=await connection.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET ${CANCEL_SET} WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating')`,[id]);if(result.affectedRows!==1){await connection.rollback();return false}
    const [after]=await connection.query<Row[]>(`SELECT status FROM ${this.t.workflows} WHERE id=? FOR UPDATE`,[id]);const closedReason=workflowSignalClosedReason(after[0]!.status as WorkflowInstance["status"]);if(closedReason!==null)await this.closePendingSignals(connection,[id],closedReason)
    // Cancelling a parent cancels its running children, transitively, in this same transaction: the cancellation is durable.
    await this.cancelDescendants(connection,id);await connection.commit();return true}catch(error){await connection.rollback().catch(()=>undefined);throw error}finally{connection.release()}}
  /** Ended children whose result is not delivered yet, oldest first (`WorkflowChildStore`). */
  async listUnsettledChildren(limit:number):Promise<readonly WorkflowInstance[]>{const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.workflows} WHERE settle_pending_at IS NOT NULL AND status IN ('succeeded','failed','cancelled','compensation_failed') ORDER BY settle_pending_at,id LIMIT ?`,[limit]);return rows.map(decode)}
  /** Idempotent; only an ended child is marked, and nothing else about the row (its revision included) changes. */
  async markChildSettled(childId:string):Promise<void>{await this.pool.query(`UPDATE ${this.t.workflows} SET settle_pending_at=NULL WHERE id=? AND settle_pending_at IS NOT NULL AND status IN ('succeeded','failed','cancelled','compensation_failed')`,[childId])}
  async listChildren(parentId:string,limit:number):Promise<readonly WorkflowInstance[]>{const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.workflows} WHERE parent_id=? ORDER BY child_key LIMIT ?`,[parentId,limit]);return rows.map(decode)}
  /** The receipts a signal prune selects (`?` is the window): past the window by the database clock, and for consumed ones not named as a live instance's resume receipt. Shared with the dry-run count. */
  private signalSelection(){
    const unreferenced=(alias:string)=>` AND NOT EXISTS (SELECT 1 FROM ${this.t.workflows} w WHERE w.id=${alias}.instance_id AND w.resume_signal_id=${alias}.id)`
    const selected=(alias:string,column:string,extra:(alias:string)=>string)=>`${alias}.${column}<TIMESTAMPADD(MICROSECOND,-?*1000,UTC_TIMESTAMP(3))${extra(alias)}`
    const unheld=(alias:string,lock:boolean)=>notHeld(mysqlHoldTables(this.database),{tenant:`(SELECT JSON_UNQUOTE(JSON_EXTRACT(hw.execution_scope,'$.tenantId')) FROM ${this.t.workflows} hw WHERE hw.id=${alias}.instance_id)`},lock)
    return {unreferenced,selected,unheld}
  }
  /** Dry run: how many receipts `prune` would select now (closed, plus consumed and unreferenced), at most `cap`; reads only, takes no lock. */
  async countPrunable(request:WorkflowSignalPruneRequest&PruneCountRequest):Promise<PruneCount>{
    const {olderThanMs}=validateWorkflowSignalPrune(request)
    const {unreferenced,selected,unheld}=this.signalSelection()
    const cap=Math.trunc(request.cap)
    const [rows]=await this.pool.query<Row[]>(`SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM ${this.t.workflowSignals} q WHERE ${selected("q","closed_at",()=>"")} AND ${unheld("q",false)} LIMIT ${cap}) a)+(SELECT COUNT(*) FROM (SELECT 1 FROM ${this.t.workflowSignals} q WHERE ${selected("q","consumed_at",unreferenced)} AND ${unheld("q",false)} LIMIT ${cap}) b) n`,[olderThanMs,olderThanMs])
    return pruneCountOf(Number(rows[0]?.n),request.cap)
  }
  /**
   * Deletes settled receipts older than `olderThanMs` by the database clock: closed receipts (the instance ended), then consumed ones the instance no
   * longer names as the receipt of its current step. Two bounded statements share the limit. The candidate keys come from a derived table (MySQL cannot select
   * from the DELETE target) and the age (and the resume reference) is checked again on delete; overlapping prunes can deadlock, so each single idempotent statement is repeated.
   */
  async prune(request:WorkflowSignalPruneRequest):Promise<WorkflowSignalPruneResult>{
    const {olderThanMs,limit}=validateWorkflowSignalPrune(request)
    const signals=this.t.workflowSignals
    const {unreferenced,selected,unheld}=this.signalSelection()
    const statement=(column:string,extra:(alias:string)=>string)=>`DELETE s FROM ${signals} s JOIN (SELECT seq FROM (SELECT q.seq FROM ${signals} q WHERE ${selected("q",column,extra)} AND ${unheld("q",true)} ORDER BY q.${column},q.seq LIMIT ?) picked) chosen ON chosen.seq=s.seq WHERE ${selected("s",column,extra)} AND ${unheld("s",true)}`
    const run=async(sql:string,batch:number)=>{const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(sql,[olderThanMs,batch,olderThanMs]),PRUNE_DEADLOCK_RETRIES);return result.affectedRows}
    const closed=await run(statement("closed_at",()=>""),limit)
    const consumed=closed>=limit?0:await run(statement("consumed_at",unreferenced),limit-closed)
    return {deleted:closed+consumed}
  }
  /** What makes an instance prunable (`?` is the window): finished, old, no child left, and a parent that is finished or gone. The prune and its dry-run count both use it. */
  private instanceCondition(lock=false):string{
    const finished=WORKFLOW_PRUNABLE_STATUSES.map(status=>`'${status}'`).join(",")
    return `${notHeld(mysqlHoldTables(this.database),{tenant:`JSON_UNQUOTE(JSON_EXTRACT(w.execution_scope,'$.tenantId'))`},lock)} AND w.status IN (${finished}) AND w.updated_at<TIMESTAMPADD(MICROSECOND,-?*1000,UTC_TIMESTAMP(3)) AND (w.has_children=0 OR NOT EXISTS (SELECT 1 FROM ${this.t.workflows} c WHERE c.parent_id=w.id)) AND (w.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM ${this.t.workflows} p WHERE p.id=w.parent_id AND p.status NOT IN (${finished})))`
  }
  /**
   * Dry run: how many instances `pruneInstances` would select now, at most `cap`; reads only, takes no lock. A parent whose children are in the same selection is not
   * counted until they are gone (a real run deletes a tree from the leaves up, over several batches), so a tree's count grows run by run.
   */
  async countPrunableInstances(request:WorkflowInstancePruneRequest&PruneCountRequest):Promise<PruneCount>{
    const {olderThanMs}=validateWorkflowInstancePrune(request)
    const [rows]=await this.pool.query<Row[]>(`SELECT COUNT(*) n FROM (SELECT 1 FROM ${this.t.workflows} w WHERE ${this.instanceCondition()} LIMIT ${Math.trunc(request.cap)}) selected`,[olderThanMs])
    return pruneCountOf(Number(rows[0]?.n),request.cap)
  }
  /**
   * Deletes finished instances last updated more than `olderThanMs` ago by the database clock, with their signal receipts, in one transaction: an instance is
   * prunable when it is finished, has no child left (`has_children` skips the lookup for the instances that never started one), and its parent (if any) is finished or gone, so a tree goes from
   * the leaves up. The rows are locked with SKIP LOCKED first, so nothing the prune deletes can change state meanwhile; overlapping prunes can deadlock, so the transaction is retried.
   */
  async pruneInstances(request:WorkflowInstancePruneRequest):Promise<WorkflowInstancePruneResult>{
    const {olderThanMs,limit}=validateWorkflowInstancePrune(request)
    const finished=WORKFLOW_PRUNABLE_STATUSES.map(status=>`'${status}'`).join(",")
    for(let attempt=0;;attempt++){
      const connection=await this.pool.getConnection()
      try{
        await connection.beginTransaction()
        // LIMIT is a validated integer, inlined because server-side prepared LIMIT parameters reject some numeric types.
        const [rows]=await connection.query<Row[]>(`SELECT w.id FROM ${this.t.workflows} w WHERE ${this.instanceCondition(true)} ORDER BY w.updated_at,w.id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,[olderThanMs])
        const ids=rows.map(row=>String(row.id))
        let deleted=0
        if(ids.length>0){
          await connection.query(`DELETE FROM ${this.t.workflowSignals} WHERE instance_id IN (?)`,[ids])
          const [result]=await connection.query<ResultSetHeader>(`DELETE FROM ${this.t.workflows} WHERE id IN (?)`,[ids])
          deleted=result.affectedRows
        }
        await connection.commit()
        return {deleted}
      }catch(error){
        await connection.rollback()
        if(isMySqlDeadlock(error)&&attempt<PRUNE_DEADLOCK_RETRIES)continue
        throw error
      }finally{connection.release()}
    }
  }
  /** The latest receipt of this name by delivery order, pending or consumed (name-based lookup; see `getSignalById`). */
  async getSignal(instanceId:string,name:string):Promise<WorkflowSignal|null>{const [rows]=await this.pool.query<Row[]>(`SELECT id,instance_id,name,payload,delivered_at FROM ${this.t.workflowSignals} WHERE instance_id=? AND name=? ORDER BY seq DESC LIMIT 1`,[instanceId,name]);return decodeSignal(rows[0])}
  /** The receipt with this id for this instance, pending or consumed. */
  async getSignalById(instanceId:string,signalId:string):Promise<WorkflowSignal|null>{const [rows]=await this.pool.query<Row[]>(`SELECT id,instance_id,name,payload,delivered_at FROM ${this.t.workflowSignals} WHERE instance_id=? AND id=?`,[instanceId,signalId]);return decodeSignal(rows[0])}

  static { explainMissingDomain(this.prototype, "mysql") }
}
