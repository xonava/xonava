import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import type {Pool,ResultSetHeader,RowDataPacket} from "mysql2/promise"
import {ConflictError,FencedOutError} from "@xonava/core/domain"
import {coveringFence} from "../drizzle-shared/fencing"
import {resolveMySqlTables,type MySqlTableOptions} from "./mysqlIdentifiers"
import {retryOnMySqlDeadlock} from "./mysqlUtils"
import {decodeStoredJobCheckpoint,validateJobProgress,validateJobProgressPrune,type JobProgress,type JobProgressFence,type JobProgressPort,type JobProgressPruneRequest,type JobProgressRetentionPort,type JobPruneResult} from "@xonava/core/execution"

const PRUNE_DEADLOCK_RETRIES=5

/** Production table names; `jobs` is the fence table read under FOR UPDATE. */
export const MYSQL_JOB_PROGRESS_TABLES=Object.freeze({jobProgress:"job_progress",jobs:"jobs"})
export type DrizzleMySqlJobProgressStoreOptions=MySqlTableOptions<keyof typeof MYSQL_JOB_PROGRESS_TABLES>

export class DrizzleMySqlJobProgressStore implements JobProgressPort,JobProgressRetentionPort{
  private readonly database:string|undefined
  private readonly t:Readonly<Record<keyof typeof MYSQL_JOB_PROGRESS_TABLES,string>>
  constructor(private readonly pool:Pick<Pool,"query"|"getConnection">,options:DrizzleMySqlJobProgressStoreOptions={}){this.t=resolveMySqlTables(MYSQL_JOB_PROGRESS_TABLES,options);this.database=options.database}
  async read(jobId:string):Promise<JobProgress|null>{return this.load(this.pool,jobId)}
  /** The progress rows a prune selects: those whose job is gone or no longer pending, retrying or running. The prune and its dry-run count both use it. */
  private idleProgress(alias:string):string{return `NOT EXISTS (SELECT 1 FROM ${this.t.jobs} j WHERE j.id=${alias}.job_id AND j.status IN ('pending','retrying','running'))`}
  /** Dry run: how many progress rows `prune` would select now, at most `cap`; reads only, takes no lock. */
  async countPrunable(request:JobProgressPruneRequest&PruneCountRequest):Promise<PruneCount>{
    validateJobProgressPrune(request)
    const [rows]=await this.pool.query<RowDataPacket[]>(`SELECT COUNT(*) n FROM (SELECT 1 FROM ${this.t.jobProgress} q WHERE ${this.idleProgress("q")} AND ${notHeld(mysqlHoldTables(this.database),{tenant:`(SELECT hj.tenant_id FROM ${this.t.jobs} hj WHERE hj.id=q.job_id)`},false)} LIMIT ${Math.trunc(request.cap)}) selected`)
    return pruneCountOf(Number(rows[0]?.n),request.cap)
  }
  /**
   * Deletes up to `limit` progress rows whose job no longer exists or is terminal: progress only resumes a pending,
   * retrying or running job. The candidate ids come from a derived table (MySQL cannot select from the DELETE target),
   * and the condition is re-checked on delete.
   */
  async prune(request?:JobProgressPruneRequest):Promise<JobPruneResult>{
    const {limit}=validateJobProgressPrune(request)
    const idle=(alias:string)=>`${this.idleProgress(alias)} AND ${notHeld(mysqlHoldTables(this.database),{tenant:`(SELECT hj.tenant_id FROM ${this.t.jobs} hj WHERE hj.id=${alias}.job_id)`})}`
    // Overlapping prunes can deadlock; the DELETE is a single idempotent statement, so it is repeated.
    const [result]=await retryOnMySqlDeadlock(()=>this.pool.query<ResultSetHeader>(`DELETE p FROM ${this.t.jobProgress} p JOIN (SELECT job_id FROM (SELECT q.job_id FROM ${this.t.jobProgress} q WHERE ${idle("q")} ORDER BY q.job_id LIMIT ${limit}) picked) chosen ON chosen.job_id=p.job_id WHERE ${idle("p")}`),PRUNE_DEADLOCK_RETRIES)
    return {deleted:result.affectedRows}
  }
  /** Reads through `executor`, so a write can return the row it just wrote from inside its own transaction. */
  private async load(executor:Pick<Pool,"query">,jobId:string):Promise<JobProgress|null>{const [rows]=await executor.query<(RowDataPacket&Record<string,unknown>)[]>(`SELECT job_id,attempt,sequence,CAST(percent AS CHAR) AS percent,checkpoint,updated_at FROM ${this.t.jobProgress} WHERE job_id=?`,[jobId]);const row=rows[0];return row?{jobId:String(row.job_id),attempt:Number(row.attempt),sequence:Number(row.sequence),...(row.percent==null?{}:{percent:Number(row.percent)}),...(row.checkpoint==null?{}:{checkpoint:decodeStoredJobCheckpoint(row.checkpoint)}),updatedAt:new Date(row.updated_at as string).toISOString()}:null}
  async write(fence:JobProgressFence,expectedSequence:number,progress:{percent?:number;checkpoint?:Record<string,unknown>}):Promise<JobProgress>{validateJobProgress(progress);const claim=coveringFence(fence.fence,"job",fence.jobId);if(!claim)throw new FencedOutError("Job progress ownership was lost");const connection=await this.pool.getConnection();try{await connection.beginTransaction();const [ownerRows]=await connection.query<RowDataPacket[]>(`SELECT 1 FROM ${this.t.jobs} WHERE id=? AND worker_id=? AND claim_token=? AND attempt=? AND lease_expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,[fence.jobId,claim.owner,claim.token,fence.attempt]);if(!ownerRows[0])throw new FencedOutError("Job progress ownership was lost", claim.resource);const [current]=await connection.query<(RowDataPacket&{sequence:number|string})[]>(`SELECT sequence FROM ${this.t.jobProgress} WHERE job_id=? FOR UPDATE`,[fence.jobId]);if(current[0]&&Number(current[0].sequence)!==expectedSequence)throw new ConflictError("Job progress sequence conflict");if(!current[0]&&expectedSequence!==0)throw new ConflictError("Job progress sequence conflict");await connection.query<ResultSetHeader>(`INSERT INTO ${this.t.jobProgress}(job_id,attempt,sequence,percent,checkpoint,updated_at) VALUES(?,?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE attempt=VALUES(attempt),sequence=VALUES(sequence),percent=VALUES(percent),checkpoint=VALUES(checkpoint),updated_at=VALUES(updated_at)`,[fence.jobId,fence.attempt,expectedSequence+1,progress.percent??null,progress.checkpoint===undefined?null:JSON.stringify(progress.checkpoint)]);const written=(await this.load(connection,fence.jobId))!;await connection.commit();return written}catch(error){await connection.rollback();throw error}finally{connection.release()}}

  static { explainMissingDomain(this.prototype, "mysql") }
}
