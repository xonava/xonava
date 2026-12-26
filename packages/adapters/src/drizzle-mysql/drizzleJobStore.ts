import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { assertQueueStatsLimit, summarizeQueue, type QueueStats } from "@xonava/core/execution"
import { decodeStoredTraceContext,encodeStoredTraceContext } from "@xonava/core/telemetry"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import type {Pool,PoolConnection,ResultSetHeader,RowDataPacket} from "mysql2/promise"
import { resolveNumberSetting } from "@xonava/core/domain"
import {uuidv7} from "uuidv7"
import type {CancelJobArgs,ClaimDueJobsArgs,CompleteJobArgs,EnqueueJobArgs,FailJobArgs,ReleaseJobArgs,StartJobArgs,JobStartResult,JobStoreCapabilities,FindPendingArgs,GetByCorrelationIdArgs,GetByIdempotencyKeyArgs,GetJobByIdArgs,GetLatestPriorScheduleExecutionArgs,JobStore,JobTransitionResult,RenewLeaseArgs,RetryJobArgs,StoredJob} from "@xonava/core/execution"
import {assertDurableIdentifier,assertDurableJob,assertJobScopeCanEnqueue,assertRequesterCanEnqueueScope,buildJobFingerprintInput,decodeStoredJobMaxAttempts,encodeStoredJobMaxAttempts,fingerprintJob,jobFingerprintMatches,JobIdempotencyConflictError,requesterJobScope,requesterTenantId,scheduleCorrelationId} from "@xonava/core/execution"
import {ConfigurationError,FENCED_OUT,createFencingToken,fencingResource,type FencingToken} from "@xonava/core/domain"
import {coveringFence} from "../drizzle-shared/fencing"
import {REQUEUEABLE_JOB_STATUSES,validateJobList,type JobAdminPort,type JobPage,type ListJobsArgs,type RequeueJobArgs} from "@xonava/core/execution"
import {pageFromRows} from "@xonava/core/domain"
import {claimFairly,fairClaim,FairClaimCursors,validateJobClaimFairness,type FairClaimDriver,type FairGroup} from "@xonava/core/execution"
import {TERMINAL_JOB_STATUSES,validateJobPrune,type JobPruneRequest,type JobPruneResult,type JobRetentionPort} from "@xonava/core/execution"
import {groupPriorities,tenantPairs,type WalkRows} from "./fairWalk"
import {isMySqlDeadlock,retryOnMySqlDeadlock} from "./mysqlUtils"
import {normalizeDrizzleError} from "../drizzle-shared/errors"
import {resolveMySqlTables,type MySqlTableOptions} from "./mysqlIdentifiers"
import {AUTHORITY_GAP_PROBE_LIMIT,readStoredAuthority} from "../drizzle-shared/executionAuthority"
import {encodeEnqueueAuthority} from "@xonava/core/execution"
import {decodePersistedJobFingerprint,decodePersistedJobScope,encodeJobScope,jobIdempotencyScope,readPersistedScopeKey,requesterIdempotencyScope} from "../drizzle-shared/jobScope"
const DEFAULT_LIST_LIMIT=100

type Row=RowDataPacket&Record<string,unknown>
const json=<T>(value:unknown):T=>typeof value==="string"?JSON.parse(value) as T:value as T
const decode=(row:Row):StoredJob=>{const scope=row.scope as StoredJob["scope"];const reserved=row.status==="running"&&row.started_at==null;const tenantId=row.tenant_id==null?null:String(row.tenant_id);return {id:String(row.id),jobType:String(row.job_type),jobVersion:Number(row.job_version),tenantId,scope,executionScope:decodePersistedJobScope(scope,tenantId,readPersistedScopeKey(row.scope_key)),payload:typeof row.payload==="string"?row.payload:JSON.stringify(row.payload),status:row.status as StoredJob["status"],priority:Number(row.priority),currentAttempt:Number(row.attempt),attemptsCompleted:reserved?Number(row.attempt):Math.max(0,Number(row.attempt)-1),reserved,maxAttempts:decodeStoredJobMaxAttempts(row.max_attempts),runAt:new Date(row.run_at as string),nextAttemptAt:row.next_attempt_at==null?null:new Date(row.next_attempt_at as string),leaseOwner:row.worker_id==null?null:String(row.worker_id),leaseExpiresAt:row.lease_expires_at==null?null:new Date(row.lease_expires_at as string),claimToken:row.claim_token==null?null:String(row.claim_token),fence:!row.worker_id||!row.claim_token?null:createFencingToken(fencingResource("job",String(row.id)),String(row.worker_id),String(row.claim_token)),idempotencyKey:row.idempotency_key==null?null:String(row.idempotency_key),fingerprint:decodePersistedJobFingerprint(row.fingerprint),correlationId:row.correlation_id==null?null:String(row.correlation_id),lastError:row.last_error==null?null:String(row.last_error),resultPayload:row.result_payload==null?null:typeof row.result_payload==="string"?row.result_payload:JSON.stringify(row.result_payload),metadata:row.metadata==null?null:json<Record<string,unknown>>(row.metadata),partitionKey:row.partition_key==null?null:String(row.partition_key),authority:readStoredAuthority(row.authority),...(row.trace_context==null?{}:{traceContext:decodeStoredTraceContext(row.trace_context)}),createdAt:new Date(row.created_at as string),startedAt:row.started_at==null?null:new Date(row.started_at as string),completedAt:row.completed_at==null?null:new Date(row.completed_at as string)}}
/** Sanitized, machine-readable history failure: never echoes provider messages or SQL text. */
const historyFailure=(error:unknown):string=>{const details=normalizeDrizzleError(error,"mysql").details as {providerCode?:string}|undefined;const code=details?.providerCode;return code&&/^[A-Za-z0-9_]{1,64}$/.test(code)?`Execution history persistence failed (provider code ${code})`:"Execution history persistence failed"}
/** Reason recorded when a final-attempt lease expires without a terminal transition. */
export const MYSQL_JOB_LEASE_EXHAUSTED_REASON="LEASE_EXPIRED_ATTEMPTS_EXHAUSTED"
const DEFAULT_DEAD_LETTER_SWEEP_LIMIT=100
const requester=(value:GetJobByIdArgs["requester"])=>value.scope==="tenant"?{sql:"scope=? AND tenant_id=?",params:[value.scope,value.tenantId]}:{sql:"scope=? AND tenant_id IS NULL",params:[requesterJobScope(value)]}

/** Production table names; override per deployment through {@link DrizzleMySqlJobStoreOptions.tables}. */
export const MYSQL_JOB_STORE_TABLES=Object.freeze({jobs:"jobs",jobExecutions:"job_executions"})
export type MySqlJobStoreTable=keyof typeof MYSQL_JOB_STORE_TABLES
export interface DrizzleMySqlJobStoreOptions extends MySqlTableOptions<MySqlJobStoreTable>{
  /**
   * "required" (default, the MySQL adapter's historical behaviour): each terminal/retry transition and its
   * job_executions row commit in one transaction; a failed history write rolls the transition back and
   * returns HISTORY_FAILED. "best_effort": the transition commits first and a history failure is reported
   * through `historyError` on an applied result.
   */
  readonly executionHistory?:"best_effort"|"required"
  /** Final-attempt jobs whose lease expired that one claim moves to dead_letter (default 100, 1 to 1000). A larger sweep clears a backlog faster and holds the claim longer. */
  readonly deadLetterSweepLimit?: number
}
/** The rows a requester's claim or probe covers: its own scope, or with reach "all-tenants" (a system requester only) system and tenant jobs. */
const claimScope=(from:Parameters<typeof requester>[0],reach:"all-tenants"|undefined)=>reach==="all-tenants"?{sql:"scope IN ('system','tenant')",params:[] as unknown[]}:requester(from)
const isLockConflict=(error:unknown)=>{const code=(error as {errno?:number}).errno;return code===1213||code===1205}
type HistoryRow={id:string;jobId:string;attempt:number;workerId:string;status:string;error:string|null}

/** Prune transactions retried after an InnoDB deadlock with concurrent dispatch. */
const PRUNE_DEADLOCK_RETRIES=5
// InnoDB can deadlock even single-row UPDATEs against concurrent claims; every write below is guarded by the claim
// token or the row's state, so a statement or transaction rolled back by a deadlock is safe to run again.
const LOCK_CONFLICT_RETRIES=5
const TERMINAL_STATUS_LIST=TERMINAL_JOB_STATUSES.map((status)=>`'${status}'`).join(",")
/** The jobs a prune selects (`?` is the window): terminal, completed longer ago than the window by the database clock. The prune and its dry-run count both use it. */
const EXPIRED_JOBS=`status IN (${TERMINAL_STATUS_LIST}) AND completed_at<TIMESTAMPADD(MICROSECOND,?*-1000,UTC_TIMESTAMP(3))`

export class DrizzleMySqlJobStore implements JobStore,JobRetentionPort,JobAdminPort{
  private readonly database:string|undefined
  private readonly t:Readonly<Record<MySqlJobStoreTable,string>>
  private readonly executionHistory:"best_effort"|"required"
  private readonly deadLetterSweepLimit:number
  /** Where each dispatcher's tenant ring stands (fair claims only). */
  private readonly fairCursors=new FairClaimCursors()
  /** Reserve/start is always on; terminal history is atomic exactly when `executionHistory` is "required". */
  get capabilities():JobStoreCapabilities{return {reserveStart:true,atomicTerminalHistory:this.executionHistory==="required",tenantFairness:true}}
  constructor(private readonly pool:Pick<Pool,"query"|"getConnection">,options:DrizzleMySqlJobStoreOptions={}){
    this.t=resolveMySqlTables(MYSQL_JOB_STORE_TABLES,options);this.database=options.database
    const mode=options.executionHistory??"required"
    if(mode!=="required"&&mode!=="best_effort")throw new ConfigurationError("executionHistory must be 'best_effort' or 'required'")
    this.executionHistory=mode
    this.deadLetterSweepLimit=resolveNumberSetting("deadLetterSweepLimit", { default: DEFAULT_DEAD_LETTER_SWEEP_LIMIT, min: 1, max: 1000 }, options.deadLetterSweepLimit)
  }
  private async insertHistory(connection:Pick<Pool,"query">,row:HistoryRow):Promise<void>{await connection.query(`INSERT INTO ${this.t.jobExecutions}(id,job_id,attempt,worker_id,status,error_message,started_at,finished_at) VALUES(?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,[row.id,row.jobId,row.attempt,row.workerId,row.status,row.error])}
  /** Best-effort history write after a committed transition: failures are reported, never thrown. */
  private async bestEffortHistory(row:HistoryRow):Promise<JobTransitionResult>{try{await this.insertHistory(this.pool,row);return {applied:true,transitionToken:row.id}}catch(error){return {applied:true,transitionToken:row.id,historyError:historyFailure(error)}}}
  private async one(sqlText:string,params:unknown[]){const [rows]=await this.pool.query<Row[]>(sqlText,params);return rows[0]?decode(rows[0]):null}
  async enqueue(args:EnqueueJobArgs){const job=args.job;const {scope,tenantId,scopeKey}=encodeJobScope(job.executionScope);const runAt=job.runAt??new Date();assertDurableJob(job,runAt);const authorityJson=encodeEnqueueAuthority(args.authority,job);const traceJson=encodeStoredTraceContext(job.traceContext,args.authority);assertRequesterCanEnqueueScope(args.requester,scope,tenantId);assertJobScopeCanEnqueue(scope,tenantId);const idempotencyScope=jobIdempotencyScope(job.executionScope);const fingerprintInput=buildJobFingerprintInput(job,runAt);const fingerprint=await fingerprintJob(fingerprintInput);const id=uuidv7();try{await this.pool.query(`INSERT INTO ${this.t.jobs}(id,job_type,job_version,tenant_id,scope,scope_key,payload,status,priority,attempt,max_attempts,run_at,next_attempt_at,idempotency_key,idempotency_scope,fingerprint,correlation_id,metadata,partition_key${authorityJson===null?"":",authority"}${traceJson===null?"":",trace_context"}) VALUES(?,?,?,?,?,?,?,'pending',?,0,?,?,?,?,?,?,?,?,?${authorityJson===null?"":",?"}${traceJson===null?"":",?"})`,[id,job.jobType,job.jobVersion,tenantId,scope,scopeKey,JSON.stringify(job.payload),job.priority??0,encodeStoredJobMaxAttempts(job.maxAttempts),runAt,runAt,job.idempotencyKey??null,idempotencyScope,fingerprint,job.correlationId??null,job.metadata?JSON.stringify(job.metadata):null,job.partitionKey??null,...(authorityJson===null?[]:[authorityJson]),...(traceJson===null?[]:[traceJson])]);return (await this.one(`SELECT * FROM ${this.t.jobs} WHERE id=?`,[id]))!}catch(error){const code=(error as {errno?:number}).errno;if(code!==1062||!job.idempotencyKey)throw error;const existing=await this.one(`SELECT * FROM ${this.t.jobs} WHERE idempotency_scope=? AND idempotency_key=?`,[idempotencyScope,job.idempotencyKey]);if(!existing)throw error;if(!(await jobFingerprintMatches(existing.fingerprint,fingerprintInput)))throw new JobIdempotencyConflictError(idempotencyScope,job.idempotencyKey);return existing}}
  async queueStats(args:{requester:GetJobByIdArgs["requester"];reach?:"all-tenants";limit:number;now?:Date}):Promise<QueueStats>{assertQueueStatsLimit(args.limit);const auth=claimScope(args.requester,args.reach===undefined?undefined:validateJobClaimFairness({reach:args.reach},args.requester).reach);const times:Date[]=[]
    // One read per status, so each is a range of the (status, due) index in due order.
    for(const status of ["pending","retrying"]){const [rows]=await this.pool.query<Row[]>(`SELECT COALESCE(next_attempt_at,run_at) AS due FROM ${this.t.jobs} WHERE status=? AND COALESCE(next_attempt_at,run_at)<=? AND ${auth.sql} ORDER BY COALESCE(next_attempt_at,run_at) LIMIT ?`,[status,args.now??new Date(),...auth.params,args.limit]);for(const row of rows)times.push(new Date(row.due as string|Date))}
    return summarizeQueue(times,args.limit)}
  async countWithoutAuthority(args:{requester:GetJobByIdArgs["requester"];reach?:"all-tenants"}):Promise<number>{const auth=claimScope(args.requester,args.reach===undefined?undefined:validateJobClaimFairness({reach:args.reach},args.requester).reach);const [rows]=await this.pool.query<Row[]>(`SELECT COUNT(*) AS waiting FROM (SELECT 1 FROM ${this.t.jobs} WHERE ${auth.sql} AND status IN ('pending','retrying') AND authority IS NULL LIMIT ${AUTHORITY_GAP_PROBE_LIMIT}) AS authority_gap`,auth.params);return Number(rows[0]?.waiting??0)}
  async getById(args:GetJobByIdArgs){const auth=requester(args.requester);return this.one(`SELECT * FROM ${this.t.jobs} WHERE id=? AND ${auth.sql}`,[args.id,...auth.params])}
  async getByCorrelationId(args:GetByCorrelationIdArgs){const auth=requester(args.requester);const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.jobs} WHERE correlation_id=? AND ${auth.sql} ORDER BY created_at DESC LIMIT 5`,[args.correlationId,...auth.params]);return rows.map(decode)}
  async getLatestPriorScheduleExecution(args:GetLatestPriorScheduleExecutionArgs){const auth=requester(args.requester);return this.one(`SELECT * FROM ${this.t.jobs} WHERE correlation_id=? AND run_at<? AND ${auth.sql} ORDER BY run_at DESC LIMIT 1`,[scheduleCorrelationId(args.scheduleId),args.beforeOccurrence,...auth.params])}
  async getByIdempotencyKey(args:GetByIdempotencyKeyArgs){const auth=requester(args.requester);const scope=requesterIdempotencyScope(args.requester);return this.one(`SELECT * FROM ${this.t.jobs} WHERE idempotency_scope=? AND idempotency_key=? AND ${auth.sql}`,[scope,args.key,...auth.params])}
  async claimDue(args:ClaimDueJobsArgs):Promise<StoredJob[]>{assertDurableIdentifier(args.workerId,"workerId",100);if(!Number.isSafeInteger(args.limit)||args.limit<=0)return [];for(let attempt=0;;attempt++){try{return await (args.fairness===undefined?this.claimDueOnce(args):this.claimFairOnce(args))}catch(error){const code=(error as {errno?:number}).errno;if(attempt>=LOCK_CONFLICT_RETRIES||(code!==1213&&code!==1205))throw error}}}
  /**
   * Candidates are the heads of their partition: a partition (per scope and tenant) offers one job per batch, so a
   * busy or backlogged partition never fills LIMIT with rows that the jobs_active_partition_uq index would reject.
   * That index counts every status='running' row, including one whose lease already lapsed, so a lapsed (crashed)
   * job takes precedence over queued siblings as the partition head: otherwise the better-ranked queued job is the
   * head, can never take the slot, and the lapsed job is never reclaimed.
   */
  private async claimDueOnce(args:ClaimDueJobsArgs):Promise<StoredJob[]>{
    const auth=requester(args.requester)
    const connection=await this.pool.getConnection()
    try{
      await connection.beginTransaction()
      const deferredHistory=await this.deadLetterExhaustedLeases(connection,auth)
      const claimed=await this.takeEligible(connection,args,this.eligible(auth,args.requireAuthority===true,args.now??new Date()),args.limit)
      await connection.commit()
      for(const history of deferredHistory)await this.bestEffortHistory(history)
      return claimed
    }catch(error){await connection.rollback();throw error}
    finally{connection.release()}
  }
  /** The conditions of a claim over `jobs j`, shared by the plain and the fair claim: scope, authority, due, a free partition and the head of it. */
  private eligible(auth:{sql:string;params:unknown[]},needAuthority:boolean,now:Date):{where:string;params:unknown[]}{
    return {where:`${auth.sql}${needAuthority?" AND j.authority IS NOT NULL":""} AND j.claimable=1 AND ((status IN ('pending','retrying') AND attempt<max_attempts AND COALESCE(next_attempt_at,run_at)<=?) OR (status='running' AND attempt<max_attempts AND lease_expires_at<UTC_TIMESTAMP(3))) AND (partition_key IS NULL OR (NOT EXISTS(SELECT 1 FROM ${this.t.jobs} sibling WHERE sibling.partition_key=j.partition_key AND sibling.scope=j.scope AND sibling.tenant_id<=>j.tenant_id AND sibling.scope_key<=>j.scope_key AND sibling.status='running' AND sibling.lease_expires_at>UTC_TIMESTAMP(3) AND sibling.id<>j.id) AND NOT EXISTS(SELECT 1 FROM ${this.t.jobs} ahead WHERE ahead.partition_key=j.partition_key AND ahead.scope=j.scope AND ahead.tenant_id<=>j.tenant_id AND ahead.scope_key<=>j.scope_key AND ahead.id<>j.id${needAuthority?" AND ahead.authority IS NOT NULL":""} AND ((ahead.status IN ('pending','retrying') AND ahead.attempt<ahead.max_attempts AND COALESCE(ahead.next_attempt_at,ahead.run_at)<=?) OR (ahead.status='running' AND ahead.attempt<ahead.max_attempts AND ahead.lease_expires_at<UTC_TIMESTAMP(3))) AND ((ahead.status='running')>(j.status='running') OR ((ahead.status='running')=(j.status='running') AND (ahead.priority,ahead.run_at,ahead.id)<(j.priority,j.run_at,j.id))))))`,params:[...auth.params,now,now]}
  }
  /** Locks up to `limit` eligible jobs in claim order (skipping locked ones) and reserves them, inside the caller's transaction. */
  private async takeEligible(connection:PoolConnection,args:ClaimDueJobsArgs,eligible:{where:string;params:unknown[]},limit:number):Promise<StoredJob[]>{
    const [rows]=await connection.query<Row[]>(`SELECT j.* FROM ${this.t.jobs} j WHERE ${eligible.where} ORDER BY priority,run_at,id LIMIT ? FOR UPDATE SKIP LOCKED`,[...eligible.params,limit])
    const claimedIds:string[]=[]
    for(const row of rows){
      const token=uuidv7()
      try{
        const [changed]=await connection.query<ResultSetHeader>(`UPDATE ${this.t.jobs} SET status='running',worker_id=?,claim_token=?,lease_expires_at=TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3)),started_at=NULL,next_attempt_at=NULL WHERE id=? AND (status<>'running' OR lease_expires_at<UTC_TIMESTAMP(3))`,[args.workerId,token,args.leaseDurationMs,row.id])
        if(changed.affectedRows===1)claimedIds.push(String(row.id))
      }catch(error){if((error as {errno?:number}).errno!==1062)throw error}
    }
    if(claimedIds.length===0)return []
    const [fresh]=await connection.query<Row[]>(`SELECT * FROM ${this.t.jobs} WHERE id IN (?)`,[claimedIds])
    const byId=new Map(fresh.map(row=>[String(row.id),row]))
    const claimed:StoredJob[]=[]
    for(const id of claimedIds){const row=byId.get(id);if(row)claimed.push(decode(row))}
    return claimed
  }
  /**
   * The fair claim (opt-in): the slots are shared across the tenants that have due work (`fairClaim`), each tenant's share taken by the plain claim's own
   * statements narrowed to that tenant, all in one transaction. With `maxRunningPerTenant` the tenants picked are first locked by name (a try-lock, so
   * dispatchers never wait for each other; a tenant another one holds is being served) and only then does the transaction begin, so its snapshot
   * holds every claim committed under those locks. The locks are released after the commit.
   */
  private async claimFairOnce(args:ClaimDueJobsArgs):Promise<StoredJob[]>{
    const fairness=validateJobClaimFairness(args.fairness,args.requester)
    const cap=fairness.maxRunningPerTenant
    const needAuthority=args.requireAuthority===true
    const now=args.now??new Date()
    const auth=claimScope(args.requester,fairness.reach)
    const eligible=this.eligible(auth,needAuthority,now)
    const connection=await this.pool.getConnection()
    const locked:string[]=[]
    const lockName="CONCAT('xj:',LEFT(SHA2(CONCAT(DATABASE(),'\\n',?),256),60))"
    let deferredHistory:HistoryRow[]=[]
    const begin=async()=>{await connection.beginTransaction();deferredHistory=await this.deadLetterExhaustedLeases(connection,auth)}
    /** Slots a tenant may still take under the limit, counted once under its lock and reduced by what this claim takes. */
    const room=new Map<string,number>()
    const groupWhere=(group:FairGroup)=>group===null?{where:"j.tenant_id IS NULL",params:[] as unknown[]}:{where:"j.tenant_id=?",params:[group] as unknown[]}
    // What a fair claim may take: the plain claim's conditions, and nothing before its run_at, so that future jobs are never read.
    const takeable={where:`${eligible.where} AND j.run_at<=?`,params:[...eligible.params,now]}
    const only=args.requester.scope==="tenant"?args.requester.tenantId:undefined
    const walk:WalkRows=async(sql,params)=>(await connection.query<Row[]>(sql,params))[0]
    /** Whether the walked pair has a job the claim may take: a constant-bound seek, so a job that is not due is never read. */
    const hasWork=async(where:{where:string;params:unknown[]},priority:number)=>{
      const [rows]=await connection.query<Row[]>(`SELECT 1 FROM ${this.t.jobs} j WHERE ${takeable.where} AND ${where.where} AND j.priority=? LIMIT 1`,[...takeable.params,...where.params,priority])
      return rows.length>0
    }
    const driver:FairClaimDriver={
      dueTenants:async(after,through,count)=>{
        // A platform requester has no tenant's jobs.
        if(args.requester.scope==="platform")return []
        const found:string[]=[]
        for await(const pair of tenantPairs(walk,this.t.jobs,now,{...(after===undefined?{}:{after}),...(through===undefined?{}:{through}),...(only===undefined?{}:{only})})){
          if(found[found.length-1]===pair.tenant||!await hasWork(groupWhere(pair.tenant),pair.priority))continue
          found.push(pair.tenant)
          if(found.length>=count)break
        }
        return found
      },
      nextPriority:async(group,after)=>{
        const where=groupWhere(group)
        for await(const priority of groupPriorities(walk,this.t.jobs,now,where,after))if(await hasWork(where,priority))return priority
        return undefined
      },
      claimPriority:async(group,priority,quota)=>{
        const where=groupWhere(group)
        const claimed=await this.takeEligible(connection,args,{where:`${takeable.where} AND ${where.where} AND j.priority=?`,params:[...takeable.params,...where.params,priority]},quota)
        if(group!==null&&cap!==undefined)room.set(group,(room.get(group)??0)-claimed.length)
        return claimed
      },
      ...(cap===undefined?{}:{room:(group:FairGroup)=>group===null?Number.MAX_SAFE_INTEGER:room.get(group)??0}),
      ...(cap===undefined?{}:{prepare:async(groups:readonly FairGroup[])=>{
        const usable:FairGroup[]=[]
        for(const group of groups){
          if(group===null){usable.push(group);continue}
          const [rows]=await connection.query<Row[]>(`SELECT GET_LOCK(${lockName},0) AS locked`,[group])
          if(Number(rows[0]?.locked)!==1)continue
          locked.push(group)
          usable.push(group)
        }
        await begin()
        const free:FairGroup[]=[]
        for(const group of usable){
          if(group===null){free.push(group);continue}
          const [rows]=await connection.query<Row[]>(`SELECT COUNT(*) AS n FROM ${this.t.jobs} WHERE scope='tenant' AND tenant_id=? AND status='running' AND lease_expires_at>UTC_TIMESTAMP(3)`,[group])
          const left=cap-Number(rows[0]?.n??0)
          room.set(group,left)
          if(left>0)free.push(group)
        }
        return free
      }}),
    }
    try{
      const claimed=await claimFairly(this.fairCursors,args,async(options)=>{
        if(cap===undefined)await begin()
        const result=await fairClaim(driver,options)
        await connection.commit()
        return result
      })
      for(const history of deferredHistory)await this.bestEffortHistory(history)
      return claimed
    }catch(error){await connection.rollback();throw error}
    finally{
      try{for(const group of locked)await connection.query(`SELECT RELEASE_LOCK(${lockName})`,[group])}
      finally{connection.release()}
    }
  }
  /**
   * A running job whose lease expired on its final attempt can never be reclaimed; move it to dead_letter (DB clock)
   * so it stops holding its partition. Required history: the dead-letter UPDATE and its job_executions row commit with the
   * claim's transaction, and a failing history write leaves the job swept-pending so the claim proceeds. Best-effort: the rows
   * are returned and written after the claim commits.
   */
  private async deadLetterExhaustedLeases(connection:PoolConnection,auth:{sql:string;params:unknown[]}):Promise<HistoryRow[]>{
    const exhausted=`${auth.sql} AND status='running' AND attempt>=max_attempts AND lease_expires_at<UTC_TIMESTAMP(3)`
    const [found]=await connection.query<Row[]>(`SELECT id,attempt,worker_id FROM ${this.t.jobs} WHERE ${exhausted} LIMIT ?`,[...auth.params,this.deadLetterSweepLimit])
    if(found.length===0)return []
    const [rows]=await connection.query<Row[]>(`SELECT id,attempt,worker_id FROM ${this.t.jobs} WHERE id IN (?) AND ${exhausted} FOR UPDATE SKIP LOCKED`,[found.map(row=>String(row.id)),...auth.params])
    const deferred:HistoryRow[]=[]
    for(const row of rows){
      const history:HistoryRow={id:uuidv7(),jobId:String(row.id),attempt:Number(row.attempt),workerId:row.worker_id==null?"lease-expiry":String(row.worker_id),status:"dead_letter",error:MYSQL_JOB_LEASE_EXHAUSTED_REASON}
      const deadLetter=()=>connection.query<ResultSetHeader>(`UPDATE ${this.t.jobs} SET status='dead_letter',last_error=?,completed_at=UTC_TIMESTAMP(3),worker_id=NULL,claim_token=NULL,lease_expires_at=NULL WHERE id=? AND status='running' AND attempt>=max_attempts AND lease_expires_at<UTC_TIMESTAMP(3)`,[MYSQL_JOB_LEASE_EXHAUSTED_REASON,row.id])
      if(this.executionHistory==="best_effort"){const [changed]=await deadLetter();if(changed.affectedRows===1)deferred.push(history);continue}
      // Required history without text-level transaction control: the history row is written first by one statement that
      // selects from the still-expired, locked job row (all or nothing), then the UPDATE runs on the same predicate.
      // A failing history write changes nothing and the job stays swept-pending; the UPDATE cannot miss a row this
      // transaction has locked, and a failure of it aborts the claim (the claim's transaction rolls the history back).
      try{
        const [recorded]=await connection.query<ResultSetHeader>(`INSERT INTO ${this.t.jobExecutions}(id,job_id,attempt,worker_id,status,error_message,started_at,finished_at) SELECT ?,id,attempt,COALESCE(worker_id,'lease-expiry'),'dead_letter',?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM ${this.t.jobs} WHERE id=? AND status='running' AND attempt>=max_attempts AND lease_expires_at<UTC_TIMESTAMP(3)`,[history.id,MYSQL_JOB_LEASE_EXHAUSTED_REASON,row.id])
        if(recorded.affectedRows!==1)continue
      }catch(error){if(isLockConflict(error))throw error;continue}
      await deadLetter()
    }
    return deferred
  }
  /**
   * Begins the attempt of a reservation: counts it and stamps started_at, fenced on worker, token, a live lease and an
   * unstarted reservation, so it applies once and never for a stale claim. A reservation is a running row without started_at.
   */
  async start(args:StartJobArgs):Promise<JobStartResult>{
    const fence=coveringFence(args.fence,"job",args.jobId)
    if(!fence)return {applied:false,reason:FENCED_OUT}
    assertDurableIdentifier(fence.owner,"workerId",100)
    const owned="id=? AND worker_id=? AND claim_token=? AND status='running'"
    const ownedParams=[args.jobId,fence.owner,fence.token]
    // The UPDATE and the read-back of the started row share one transaction: the row lock the UPDATE takes is held until the
    // read-back is done, so a release, cancel or expiry cannot slip between them and make an applied start report failure.
    // A deadlock rolls the whole transaction back, and the fence (started_at IS NULL) makes running it again safe.
    for(let attempt=0;;attempt++){
      const connection=await this.pool.getConnection()
      try{
        await connection.beginTransaction()
        const [result]=await connection.query<ResultSetHeader>(`UPDATE ${this.t.jobs} SET attempt=attempt+1,started_at=COALESCE(?,UTC_TIMESTAMP(3)) WHERE ${owned} AND started_at IS NULL AND attempt<max_attempts AND lease_expires_at>UTC_TIMESTAMP(3)`,[args.now??null,...ownedParams])
        if(result.affectedRows===1){const [rows]=await connection.query<Row[]>(`SELECT * FROM ${this.t.jobs} WHERE ${owned}`,ownedParams);await connection.commit();return rows[0]?{applied:true,job:decode(rows[0])}:{applied:false,reason:"INVALID_STATE"}}
        await connection.commit()
        break
      }catch(error){await connection.rollback();if(isMySqlDeadlock(error)&&attempt<LOCK_CONFLICT_RETRIES)continue;throw error}
      finally{connection.release()}
    }
    const [current]=await this.pool.query<Row[]>(`SELECT id FROM ${this.t.jobs} WHERE ${owned} AND lease_expires_at>UTC_TIMESTAMP(3)`,ownedParams)
    return {applied:false,reason:current[0]?"INVALID_STATE":FENCED_OUT}
  }
  async renewLease(args:RenewLeaseArgs){const fence=coveringFence(args.fence,"job",args.jobId);if(!fence)return false;assertDurableIdentifier(fence.owner,"workerId",100);if(!Number.isFinite(args.extendByMs)||args.extendByMs<=0)return false;const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(`UPDATE ${this.t.jobs} SET lease_expires_at=GREATEST(lease_expires_at,TIMESTAMPADD(MICROSECOND,?*1000,UTC_TIMESTAMP(3))) WHERE id=? AND worker_id=? AND claim_token=? AND status='running' AND lease_expires_at>UTC_TIMESTAMP(3)`,[args.extendByMs,args.jobId,fence.owner,fence.token]),LOCK_CONFLICT_RETRIES);return result.affectedRows===1}
  private async transition(args:{jobId:string;fence:FencingToken;attempt:number;status:string;set:string;values:unknown[];error?:string;guard?:string}):Promise<JobTransitionResult>{
    const fence=coveringFence(args.fence,"job",args.jobId)
    if(!fence)return {applied:false,reason:FENCED_OUT}
    const token=uuidv7()
    const history:HistoryRow={id:token,jobId:args.jobId,attempt:args.attempt,workerId:fence.owner,status:args.status,error:args.error??null}
    const update=`UPDATE ${this.t.jobs} SET ${args.set} WHERE id=? AND worker_id=? AND claim_token=? AND attempt=? AND status='running' AND started_at IS NOT NULL AND lease_expires_at>UTC_TIMESTAMP(3)${args.guard??""}`
    const params=[...args.values,args.jobId,fence.owner,fence.token,args.attempt]
    if(this.executionHistory==="best_effort"){const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(update,params),LOCK_CONFLICT_RETRIES);if(result.affectedRows!==1)return {applied:false,reason:FENCED_OUT};return this.bestEffortHistory(history)}
    for(let attempt=0;;attempt++){
      const connection=await this.pool.getConnection()
      try{await connection.beginTransaction();const [result]=await connection.query<ResultSetHeader>(update,params);if(result.affectedRows!==1){await connection.rollback();return {applied:false,reason:FENCED_OUT}}await this.insertHistory(connection,history);await connection.commit();return {applied:true,transitionToken:token}}
      catch(error){await connection.rollback();if(isMySqlDeadlock(error)&&attempt<LOCK_CONFLICT_RETRIES)continue;return {applied:false,reason:"HISTORY_FAILED",historyError:historyFailure(error)}}
      finally{connection.release()}
    }
  }
  /** Dry run: how many jobs `prune` would select now (its own condition, `?` is the window), at most `cap`; reads only, takes no lock. */
  async countPrunable(request:JobPruneRequest&PruneCountRequest):Promise<PruneCount>{
    const {completedTtlMs}=validateJobPrune(request)
    const [rows]=await this.pool.query<Row[]>(`SELECT COUNT(*) n FROM (SELECT 1 FROM ${this.t.jobs} WHERE ${EXPIRED_JOBS} AND ${notHeld(mysqlHoldTables(this.database),{tenant:`${this.t.jobs}.tenant_id`},false)} LIMIT ${Math.trunc(request.cap)}) selected`,[completedTtlMs])
    return pruneCountOf(Number(rows[0]?.n),request.cap)
  }
  /**
   * Deletes up to `limit` terminal jobs whose `completed_at` is older than `completedTtlMs` by the database clock, with
   * their execution history, in one transaction. Candidates are locked with SKIP LOCKED and the condition is re-checked
   * on delete. A bounded sweep then removes history rows whose job no longer exists.
   */
  async prune(request:JobPruneRequest):Promise<JobPruneResult>{
    const {completedTtlMs,limit}=validateJobPrune(request)
    const expired=EXPIRED_JOBS
    let deleted=0
    for(let attempt=0;;attempt++){
      const connection=await this.pool.getConnection()
      try{
        await connection.beginTransaction()
        // LIMIT is a validated integer, inlined because server-side prepared LIMIT parameters reject some numeric types.
        const [rows]=await connection.query<Row[]>(`SELECT id FROM ${this.t.jobs} WHERE ${expired} AND ${notHeld(mysqlHoldTables(this.database),{tenant:`${this.t.jobs}.tenant_id`})} ORDER BY id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,[completedTtlMs])
        const ids=rows.map((row)=>String(row.id))
        if(ids.length>0){
          const [result]=await connection.query<ResultSetHeader>(`DELETE FROM ${this.t.jobs} WHERE id IN (?) AND ${expired}`,[ids,completedTtlMs])
          deleted=result.affectedRows
          await connection.query(`DELETE FROM ${this.t.jobExecutions} WHERE job_id IN (?)`,[ids])
        }
        await connection.commit()
        break
      }catch(error){
        await connection.rollback()
        if(isMySqlDeadlock(error)&&attempt<PRUNE_DEADLOCK_RETRIES)continue
        throw error
      }finally{connection.release()}
    }
    // The sweep scans the execution history, so it runs only after a batch that deleted jobs (the only way a crash between the two deletes leaves orphans).
    if(deleted>0){
      // MySQL cannot LIMIT a multi-table DELETE, so the orphan ids come from a derived table.
      // Overlapping prunes can deadlock on this sweep as well; it is a single idempotent statement, so it is repeated.
      await retryOnMySqlDeadlock(()=>this.pool.query(`DELETE FROM ${this.t.jobExecutions} WHERE id IN (SELECT id FROM (SELECT e.id FROM ${this.t.jobExecutions} e LEFT JOIN ${this.t.jobs} j ON j.id=e.job_id WHERE j.id IS NULL AND ${notHeld(mysqlHoldTables(this.database),"any")} ORDER BY e.id LIMIT ${limit}) orphans)`),PRUNE_DEADLOCK_RETRIES)
    }
    return {deleted}
  }
  markSucceeded(args:CompleteJobArgs){return this.transition({...args,status:"succeeded",set:"status='succeeded',result_payload=?,completed_at=UTC_TIMESTAMP(3),worker_id=NULL,claim_token=NULL,lease_expires_at=NULL",values:[args.result?JSON.stringify(args.result):null]})}
  /** Gives a live claim back without consuming an attempt: a started claim's attempt is returned, a reservation had none. */
  async release(args:ReleaseJobArgs):Promise<JobTransitionResult>{const fence=coveringFence(args.fence,"job",args.jobId);if(!fence)return {applied:false,reason:FENCED_OUT};const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(`UPDATE ${this.t.jobs} SET status='retrying',attempt=IF(started_at IS NOT NULL,GREATEST(attempt-1,0),attempt),next_attempt_at=?,last_error=?,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL WHERE id=? AND worker_id=? AND claim_token=? AND status='running' AND lease_expires_at>UTC_TIMESTAMP(3)`,[args.nextAttemptAt,args.reason.slice(0,512),args.jobId,fence.owner,fence.token]),LOCK_CONFLICT_RETRIES);return result.affectedRows===1?{applied:true}:{applied:false,reason:FENCED_OUT}}
  markRetrying(args:RetryJobArgs){return this.transition({...args,status:"retrying",set:"status='retrying',next_attempt_at=?,last_error=?,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL",values:[args.nextAttemptAt,args.error],error:args.error,guard:" AND attempt<max_attempts"})}
  markFailed(args:FailJobArgs){return this.transition({...args,set:"status=?,last_error=?,completed_at=UTC_TIMESTAMP(3),worker_id=NULL,claim_token=NULL,lease_expires_at=NULL",values:[args.status,args.error],error:args.error})}
  async cancel(args:CancelJobArgs):Promise<JobTransitionResult>{
    const auth=requester(args.requester);const token=uuidv7();const reason=args.reason??null
    const cancelSql=`UPDATE ${this.t.jobs} SET status='cancelled',completed_at=UTC_TIMESTAMP(3),last_error=?,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL WHERE id=? AND ${auth.sql} AND status NOT IN ('succeeded','failed','cancelled','dead_letter')`
    if(this.executionHistory==="best_effort"){
      const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(cancelSql,[reason,args.jobId,...auth.params]),LOCK_CONFLICT_RETRIES)
      if(result.affectedRows!==1)return {applied:false,reason:"INVALID_STATE"}
      const [rows]=await this.pool.query<Row[]>(`SELECT attempt FROM ${this.t.jobs} WHERE id=?`,[args.jobId])
      return this.bestEffortHistory({id:token,jobId:args.jobId,attempt:Number(rows[0]?.attempt??0),workerId:"cancellation",status:"cancelled",error:reason})
    }
    for(let attempt=0;;attempt++){
      const connection=await this.pool.getConnection()
      try{await connection.beginTransaction();const [rows]=await connection.query<Row[]>(`SELECT attempt FROM ${this.t.jobs} WHERE id=? AND ${auth.sql} AND status NOT IN ('succeeded','failed','cancelled','dead_letter') FOR UPDATE`,[args.jobId,...auth.params]);if(!rows[0]){await connection.rollback();return {applied:false,reason:"INVALID_STATE"}}await connection.query(cancelSql,[reason,args.jobId,...auth.params]);await this.insertHistory(connection,{id:token,jobId:args.jobId,attempt:Number(rows[0].attempt),workerId:"cancellation",status:"cancelled",error:reason});await connection.commit();return {applied:true,transitionToken:token}}
      catch(error){await connection.rollback();if(isMySqlDeadlock(error)&&attempt<LOCK_CONFLICT_RETRIES)continue;return {applied:false,reason:"HISTORY_FAILED",historyError:historyFailure(error)}}
      finally{connection.release()}
    }
  }
  /** Newest first by job id (uuid v7, time-ordered), inside the requester's scope; see JobAdminPort. */
  async list(args:ListJobsArgs):Promise<JobPage>{const page=validateJobList(args);const auth=requester(args.requester);const params:unknown[]=[...auth.params];let filter="";if(page.status!==undefined){filter+=" AND status=?";params.push(page.status)}if(page.jobType!==undefined){filter+=" AND job_type=?";params.push(page.jobType)}if(page.cursor!==undefined){filter+=" AND id<?";params.push(page.cursor)}params.push(page.limit+1);const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.jobs} WHERE ${auth.sql}${filter} ORDER BY id DESC LIMIT ?`,params);const {items,nextCursor}=pageFromRows(rows.map(decode),page.limit,(job)=>job.id);return {jobs:items,nextCursor}}
  /** One compare-and-set on status and scope: a job a worker holds (running) or any non-failed job is never touched. See JobAdminPort. */
  async requeue(args:RequeueJobArgs):Promise<JobTransitionResult>{const auth=requester(args.requester);const statuses=REQUEUEABLE_JOB_STATUSES.map((status)=>`'${status}'`).join(",");const [changed]=await this.pool.query<ResultSetHeader>(`UPDATE ${this.t.jobs} SET status='pending',attempt=0,next_attempt_at=UTC_TIMESTAMP(3),started_at=NULL,completed_at=NULL,result_payload=NULL,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL WHERE id=? AND ${auth.sql} AND status IN (${statuses})`,[args.jobId,...auth.params]);return changed.affectedRows>0?{applied:true}:{applied:false,reason:"INVALID_STATE"}}
  async findPending(args:FindPendingArgs){const auth=requester(args.requester);const params:unknown[]=[...auth.params];let filter="";if(args.jobType){filter=" AND job_type=?";params.push(args.jobType)}params.push(resolveNumberSetting("findPending limit", { default: DEFAULT_LIST_LIMIT, min: 1, max: 10_000 }, args.limit));const [rows]=await this.pool.query<Row[]>(`SELECT * FROM ${this.t.jobs} WHERE status IN ('pending','retrying') AND ${auth.sql}${filter} ORDER BY priority,created_at LIMIT ?`,params);return rows.map(decode)}

  static { explainMissingDomain(this.prototype, "mysql") }
}
