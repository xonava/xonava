import { encodeStartAuthority } from "@xonava/core/workflow"
import {createFencingToken,fencingResource} from "@xonava/core/domain"
import {coveringFence} from "../drizzle-shared/fencing"
import { readStoredAuthority } from "../drizzle-shared/executionAuthority"
import type {Pool,PoolConnection,RowDataPacket,ResultSetHeader} from "mysql2/promise"
import {uuidv7} from "uuidv7"
import { TimeoutError } from "@xonava/core/domain"
import type { StartWorkflowInput, WorkflowFence, WorkflowStore } from "@xonava/core/workflow"
import type {WorkflowClaim,WorkflowInstance,WorkflowSignal,WorkflowSignalDelivery} from "@xonava/core/workflow"
import {assertWorkflowDurableValue,isWorkflowSignalWait,resolveWorkflowSignalDedupe,validateWorkflowSignalPrune,workflowSignalClosedReason} from "@xonava/core/workflow"
import type {WorkflowSignalPruneRequest,WorkflowSignalPruneResult,WorkflowSignalRetentionPort} from "@xonava/core/workflow"
import {retryOnMySqlDeadlock} from "./mysqlUtils"
import {resolveMySqlTables,type MySqlTableOptions} from "./mysqlIdentifiers"
import {decodeWorkflowFailure,encodeWorkflowFailure} from "../drizzle-shared/workflowFailureCodec"

type Row=RowDataPacket&Record<string,unknown>
const json=<T>(value:unknown):T=>typeof value==="string"?JSON.parse(value) as T:value as T
const decode=(row:Row):WorkflowInstance=>({id:String(row.id),workflowType:String(row.workflow_type),workflowVersion:Number(row.workflow_version),executionScope:json(row.execution_scope),status:row.status as WorkflowInstance["status"],currentStep:String(row.current_step),variables:json(row.variables),stepAttempt:Number(row.step_attempt),compensationStack:json(row.compensation_stack),waitingSignal:row.waiting_signal==null?null:String(row.waiting_signal),wakeAt:row.wake_at==null?null:new Date(row.wake_at as string),outcome:row.outcome==null?null:row.outcome as WorkflowInstance["outcome"],revision:Number(row.revision),resumeSignalId:row.resume_signal_id==null?null:String(row.resume_signal_id),failure:decodeWorkflowFailure(row.failure),authority:readStoredAuthority(row.authority),leaseOwner:row.lease_owner==null?null:String(row.lease_owner),claimToken:row.claim_token==null?null:String(row.claim_token),leaseExpiresAt:row.lease_expires_at==null?null:new Date(row.lease_expires_at as string),createdAt:new Date(row.created_at as string),updatedAt:new Date(row.updated_at as string)})

const TERMINAL_STATUSES=new Set(["succeeded","failed","cancelled","compensation_failed"])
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
export class DrizzleMySqlWorkflowStore implements WorkflowStore,WorkflowSignalRetentionPort{
  private readonly t:Readonly<Record<keyof typeof MYSQL_WORKFLOW_STORE_TABLES,string>>
  constructor(private readonly pool:Pick<Pool,"query"|"getConnection">,options:DrizzleMySqlWorkflowStoreOptions={}){this.t=resolveMySqlTables(MYSQL_WORKFLOW_STORE_TABLES,options)}
  async start(input:StartWorkflowInput){assertWorkflowDurableValue(input.variables);const authority=encodeStartAuthority(input);await this.pool.query(`INSERT INTO ${this.t.workflows}(id,workflow_type,workflow_version,execution_scope,status,current_step,variables,compensation_stack${authority===null?"":",authority"}) VALUES(?,?,?,?,'pending',?,?,JSON_ARRAY()${authority===null?"":",?"})`,[input.id,input.workflowType,input.workflowVersion,JSON.stringify(input.executionScope),input.initialStep,JSON.stringify(input.variables),...(authority===null?[]:[authority])]);return (await this.get(input.id))!}
  async get(id:string){const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.workflows} WHERE id=?`,[id]);return rows[0]?decode(rows[0]):null}
  async countWithoutAuthority():Promise<number>{const [rows]=await this.pool.query<Row[]>(`SELECT COUNT(*) AS waiting FROM ${this.t.workflows} WHERE authority IS NULL AND status NOT IN ('succeeded','failed','cancelled','compensation_failed')`);return Number(rows[0]?.waiting??0)}
  async claimDue(args:{workerId:string;limit:number;leaseDurationMs:number;now?:Date;requireAuthority?:boolean}):Promise<readonly WorkflowClaim[]>{if(!Number.isSafeInteger(args.limit)||args.limit<=0||!Number.isFinite(args.leaseDurationMs)||args.leaseDurationMs<0)return [];const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [rows]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE (status='pending' OR (status='compensating' AND (wake_at IS NULL OR wake_at<=UTC_TIMESTAMP(3))) OR (status='waiting' AND wake_at IS NOT NULL AND wake_at<=UTC_TIMESTAMP(3))) AND (lease_expires_at IS NULL OR lease_expires_at<=UTC_TIMESTAMP(3))${args.requireAuthority===true?" AND authority IS NOT NULL":""} ORDER BY updated_at LIMIT ? FOR UPDATE SKIP LOCKED`,[args.limit]);const claimed:WorkflowClaim[]=[];for(const row of rows){const token=uuidv7();await connection.query(`UPDATE ${this.t.workflows} SET status=IF(status='waiting','pending',status),lease_owner=?,claim_token=?,lease_expires_at=TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3)),step_attempt=step_attempt+1,revision=revision+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?`,[args.workerId,token,args.leaseDurationMs,row.id]);const [fresh]=await connection.query<Row[]>(`SELECT * FROM ${this.t.workflows} WHERE id=?`,[row.id]);{const instance=decode(fresh[0]!);claimed.push({instance,fence:createFencingToken(fencingResource("workflow",instance.id),args.workerId,token)})}}await connection.commit();return claimed}catch(error){await connection.rollback();throw error}finally{connection.release()}}
  async assertLease(fence:WorkflowFence){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;const [rows]=await this.pool.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3)`,[fence.instanceId,claim.owner,claim.token,fence.revision]);return rows.length===1}
  async renewLease(fence:WorkflowFence,extendByMs:number){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;if(!Number.isFinite(extendByMs)||extendByMs<=0)return false;const [result]=await this.pool.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET lease_expires_at=GREATEST(lease_expires_at,TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3))) WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3)`,[extendByMs,fence.instanceId,claim.owner,claim.token,fence.revision]);return result.affectedRows===1}
  /**
   * Fenced transition. Every read is a locking read: under REPEATABLE READ a plain read would use the transaction's
   * snapshot and could miss a delivery that committed while this commit waited for the row lock. The workflow row is
   * locked first (fence in the predicate); for a signal wait the oldest pending receipt of the awaited name is then
   * locked and consumed in the same transaction. Deliveries lock the same row first, so they serialize with this commit.
   */
  async commit(fence:WorkflowFence,next:WorkflowInstance){const claim=coveringFence(fence.fence,"workflow",fence.instanceId);if(!claim)return false;const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [locked]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflows} WHERE id=? AND lease_owner=? AND claim_token=? AND revision=? AND lease_expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,[fence.instanceId,claim.owner,claim.token,fence.revision]);if(locked.length!==1){await connection.rollback();return false}let buffered:string|null=null;if(isWorkflowSignalWait(next)){const [pending]=await connection.query<Row[]>(`SELECT id,seq FROM ${this.t.workflowSignals} WHERE instance_id=? AND name=? AND consumed_at IS NULL AND closed_at IS NULL ORDER BY consumed_at,closed_at,seq LIMIT 1 FOR UPDATE`,[fence.instanceId,next.waitingSignal]);if(pending[0]){buffered=String(pending[0].id);await connection.query(`UPDATE ${this.t.workflowSignals} SET consumed_at=UTC_TIMESTAMP(3),consumed_revision=? WHERE seq=?`,[fence.revision+1,pending[0].seq])}}
    // A consumed receipt stores the resumed shape (resumeWorkflowFromBufferedSignal): pending, attempt 0, no timer, resume receipt set.
    await connection.query(`UPDATE ${this.t.workflows} SET workflow_version=?,status=?,current_step=?,variables=?,step_attempt=?,compensation_stack=?,waiting_signal=?,wake_at=?,outcome=?,failure=?,resume_signal_id=?,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND lease_owner=? AND claim_token=? AND revision=?`,[next.workflowVersion,buffered?"pending":next.status,next.currentStep,JSON.stringify(next.variables),buffered?0:next.stepAttempt,JSON.stringify(next.compensationStack),next.waitingSignal,buffered?null:next.wakeAt,next.outcome,encodeWorkflowFailure(next.failure),buffered??next.resumeSignalId??null,fence.instanceId,claim.owner,claim.token,fence.revision]);
    // An instance that ends takes its pending receipts with it, in this transaction: the instance row is locked, so a delivery either committed before (and is closed here) or runs after this commit and finds the instance terminal (and stores nothing).
    const closedReason=workflowSignalClosedReason(next.status);if(closedReason!==null)await this.closePendingSignals(connection,fence.instanceId,closedReason);await connection.commit();return true}catch(error){await connection.rollback().catch(()=>undefined);throw error}finally{connection.release()}}
  /**
   * Records a signal receipt and, when the instance is waiting for that name, consumes the oldest pending receipt of the
   * name and wakes the instance. The instance row is locked FOR UPDATE before anything is inserted, so deliveries and
   * commits of one instance serialize there: the per-instance delivery order (`seq`) is the commit order and a delivery
   * never misses a concurrent wait commit. An unknown or terminal instance stores nothing.
   */
  async deliverSignal(signal:WorkflowSignalDelivery){const global=resolveWorkflowSignalDedupe(signal.dedupe)==="global";const lockKey=`${this.t.workflowSignals}:${signal.id}`;let locked=false;const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [instance]=await connection.query<Row[]>(`SELECT status,wake_at,waiting_signal,revision FROM ${this.t.workflows} WHERE id=? FOR UPDATE`,[signal.instanceId]);const row=instance[0];if(!row){await connection.rollback();return {delivered:false,duplicate:false}}
    // A receipt id is unique per instance (the unique key), even when this instance is terminal. `dedupe: "global"` widens the check
    // to every instance; concurrent global deliveries of one id serialize on a named lock held until after the commit.
    if(global){const [lock]=await connection.query<Row[]>("SELECT GET_LOCK(CONCAT('xonava:wfsig:',SHA1(?)),10) AS got",[lockKey]);if(Number(lock[0]?.got)!==1)throw new TimeoutError("Could not serialize the global workflow signal delivery",undefined,"lock_timeout");locked=true}
    const [existing]=await connection.query<Row[]>(`SELECT id FROM ${this.t.workflowSignals} WHERE id=?${global?"":" AND instance_id=?"}`,global?[signal.id]:[signal.id,signal.instanceId]);if(existing.length>0){await connection.rollback();return {delivered:false,duplicate:true}}
    if(TERMINAL_STATUSES.has(String(row.status))){await connection.rollback();return {delivered:false,duplicate:false}}
    try{await connection.query(`INSERT INTO ${this.t.workflowSignals}(id,instance_id,name,payload) VALUES(?,?,?,?)`,[signal.id,signal.instanceId,signal.name,JSON.stringify(signal.payload)])}catch(error){if((error as {errno?:number}).errno!==1062)throw error;await connection.rollback();return {delivered:false,duplicate:true}}
    if(row.status==="waiting"&&row.wake_at==null&&row.waiting_signal===signal.name){const [pending]=await connection.query<Row[]>(`SELECT id,seq FROM ${this.t.workflowSignals} WHERE instance_id=? AND name=? AND consumed_at IS NULL AND closed_at IS NULL ORDER BY consumed_at,closed_at,seq LIMIT 1 FOR UPDATE`,[signal.instanceId,signal.name]);const oldest=String(pending[0]!.id);await connection.query(`UPDATE ${this.t.workflowSignals} SET consumed_at=UTC_TIMESTAMP(3),consumed_revision=? WHERE seq=?`,[Number(row.revision)+1,pending[0]!.seq]);await connection.query(`UPDATE ${this.t.workflows} SET status='pending',wake_at=NULL,step_attempt=0,resume_signal_id=?,revision=revision+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?`,[oldest,signal.instanceId])}
    await connection.commit();return {delivered:true,duplicate:false}}catch(error){await connection.rollback().catch(()=>undefined);throw error}finally{if(locked)await connection.query("SELECT RELEASE_LOCK(CONCAT('xonava:wfsig:',SHA1(?)))",[lockKey]).catch(()=>undefined);connection.release()}}
  /** Closes the pending receipts of an instance that just ended. Receipts that a delivery committed before this transaction got the instance row lock are visible to this locking write. */
  private async closePendingSignals(connection:Pick<PoolConnection,"query">,instanceId:string,reason:string){await connection.query(`UPDATE ${this.t.workflowSignals} SET closed_at=UTC_TIMESTAMP(3),closed_reason=? WHERE instance_id=? AND consumed_at IS NULL AND closed_at IS NULL`,[reason,instanceId])}
  /** Cancels an instance that is not terminal or compensating; one with nothing to compensate is cancelled at once and its pending receipts are closed in the same transaction. */
  async cancel(id:string){const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [result]=await connection.query<ResultSetHeader>(`UPDATE ${this.t.workflows} SET status=IF(JSON_LENGTH(compensation_stack)>0,'compensating','cancelled'),outcome=IF(JSON_LENGTH(compensation_stack)>0,NULL,'cancelled'),failure=JSON_OBJECT('code','CANCELLED','message','Workflow was cancelled','step',current_step,'phase','execute','attempt',step_attempt,'at',DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ')),step_attempt=0,waiting_signal=NULL,resume_signal_id=NULL,wake_at=NULL,revision=revision+1,lease_owner=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','compensation_failed','compensating')`,[id]);if(result.affectedRows!==1){await connection.rollback();return false}
    const [after]=await connection.query<Row[]>(`SELECT status FROM ${this.t.workflows} WHERE id=? FOR UPDATE`,[id]);const closedReason=workflowSignalClosedReason(after[0]!.status as WorkflowInstance["status"]);if(closedReason!==null)await this.closePendingSignals(connection,id,closedReason);await connection.commit();return true}catch(error){await connection.rollback().catch(()=>undefined);throw error}finally{connection.release()}}
  /**
   * Deletes settled receipts older than `olderThanMs` by the database clock: closed receipts (the instance ended), then consumed ones the instance no
   * longer names as the receipt of its current step. Two bounded statements share the limit. The candidate keys come from a derived table (MySQL cannot select
   * from the DELETE target) and the age (and the resume reference) is checked again on delete; overlapping prunes can deadlock, so each single idempotent statement is repeated.
   */
  async prune(request:WorkflowSignalPruneRequest):Promise<WorkflowSignalPruneResult>{
    const {olderThanMs,limit}=validateWorkflowSignalPrune(request)
    const signals=this.t.workflowSignals
    const statement=(column:string,extra:(alias:string)=>string)=>`DELETE s FROM ${signals} s JOIN (SELECT seq FROM (SELECT q.seq FROM ${signals} q WHERE q.${column}<TIMESTAMPADD(MICROSECOND,-?*1000,UTC_TIMESTAMP(3))${extra("q")} ORDER BY q.${column},q.seq LIMIT ?) picked) chosen ON chosen.seq=s.seq WHERE s.${column}<TIMESTAMPADD(MICROSECOND,-?*1000,UTC_TIMESTAMP(3))${extra("s")}`
    const unreferenced=(alias:string)=>` AND NOT EXISTS (SELECT 1 FROM ${this.t.workflows} w WHERE w.id=${alias}.instance_id AND w.resume_signal_id=${alias}.id)`
    const run=async(sql:string,batch:number)=>{const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(sql,[olderThanMs,batch,olderThanMs]),PRUNE_DEADLOCK_RETRIES);return result.affectedRows}
    const closed=await run(statement("closed_at",()=>""),limit)
    const consumed=closed>=limit?0:await run(statement("consumed_at",unreferenced),limit-closed)
    return {deleted:closed+consumed}
  }
  /** The latest receipt of this name by delivery order, pending or consumed (name-based lookup; see `getSignalById`). */
  async getSignal(instanceId:string,name:string):Promise<WorkflowSignal|null>{const [rows]=await this.pool.query<Row[]>(`SELECT id,instance_id,name,payload,delivered_at FROM ${this.t.workflowSignals} WHERE instance_id=? AND name=? ORDER BY seq DESC LIMIT 1`,[instanceId,name]);return decodeSignal(rows[0])}
  /** The receipt with this id for this instance, pending or consumed. */
  async getSignalById(instanceId:string,signalId:string):Promise<WorkflowSignal|null>{const [rows]=await this.pool.query<Row[]>(`SELECT id,instance_id,name,payload,delivered_at FROM ${this.t.workflowSignals} WHERE instance_id=? AND id=?`,[instanceId,signalId]);return decodeSignal(rows[0])}
}
