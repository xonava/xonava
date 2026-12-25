import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import {sql} from "drizzle-orm"
import type {AnyMySqlTable} from "drizzle-orm/mysql-core"
import {ConflictError} from "@xonava/core/domain"
import { validateIdempotencyPrune, type ClaimedPendingInvalidation, type IdempotencyAcquireResult, type IdempotencyCommitItem, type IdempotencyCompletion, type IdempotencyFinalizationPort, type IdempotencyLease, type IdempotencyPruneRequest, type IdempotencyPruneResult, type IdempotencyRequest, type IdempotencyRetentionPort, type TransactionalIdempotencyPort } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type {MySqlDatabaseLike} from "./drizzleRepository"
import {mySqlSessions} from "./mysqlSessions"
import {getMySqlAffectedRows} from "./mysqlUtils"
import {encodeResourceVersion,parseInvalidations,resolveExistingIdempotency,serializeInvalidations} from "../drizzle-shared/idempotency"
import {resolveLeaseLimit,validateLeaseDuration,validateLeaseOwner} from "../drizzle-shared/lease"

const duplicate=(error:unknown)=>{let current=error;for(let depth=0;depth<5&&current;depth++){if(typeof current==="object"&&((current as {errno?:number}).errno===1062||(current as {code?:string}).code==="ER_DUP_ENTRY"))return true;current=typeof current==="object"&&"cause" in current?(current as {cause?:unknown}).cause:undefined}return false}
const deadlock=(error:unknown)=>{let current=error;for(let depth=0;depth<5&&current;depth++){if(typeof current==='object'&&((current as {errno?:number}).errno===1213||(current as {code?:string}).code==='ER_LOCK_DEADLOCK'))return true;current=typeof current==='object'&&'cause' in current?(current as {cause?:unknown}).cause:undefined}return false}
// JSON columns hand back parsed values, so a response is always re-serialised; JSON null is stored as the JSON document null, never SQL NULL.
const resultValue=(result:unknown)=>sql`CAST(${JSON.stringify(result)} AS JSON)`
const rowJson=(value:unknown)=>typeof value==="string"?JSON.parse(value) as unknown:value
const normalized=(row:Record<string,unknown>):Record<string,unknown>=>({...row,...(row.status==="completed"?{result:JSON.stringify(row.result??null)}:{}),...(row.pendingInvalidations!==null&&row.pendingInvalidations!==undefined&&typeof row.pendingInvalidations!=="string"?{pendingInvalidations:JSON.stringify(row.pendingInvalidations)}:{})})

/** Fresh inserts retried when a conflicting reservation is abandoned or pruned before it can be read. */
const VANISHED_RETRIES=2
/** Prune statements retried after an InnoDB deadlock with a concurrent acquire. */
const PRUNE_DEADLOCK_RETRIES=5

export class DrizzleMySqlIdempotencyStore<TResult> implements TransactionalIdempotencyPort<TResult>,IdempotencyFinalizationPort<TResult>,IdempotencyRetentionPort{
  constructor(private readonly db:MySqlDatabaseLike,private readonly table:AnyMySqlTable){}
  private async existing(scope:string,key:string){const row=(await this.db.select().from(this.table).where(sql`scope=${scope} AND \`key\`=${key}`).limit(1))[0] as Record<string,unknown>|undefined;return row?normalized(row):undefined}
  private async poison(row:Record<string,unknown>):Promise<void>{await this.db.update(this.table).set({status:"poisoned"}).where(sql`scope=${row.scope} AND \`key\`=${row.key} AND token=${row.token} AND status='business-committed'`)}
  private async resolveExistingSafely(request:IdempotencyRequest,row:Record<string,unknown>){try{return resolveExistingIdempotency<TResult>(request,row)}catch(error){if(row.status==="business-committed")await this.poison(row);throw error}}
  async acquire(request:IdempotencyRequest):Promise<IdempotencyAcquireResult<TResult>>{const leaseDurationMs=validateLeaseDuration(request.leaseDurationMs);const token=crypto.randomUUID();let vanished=0;for(let attempt=0;;attempt++){try{await this.db.insert(this.table).values({id:crypto.randomUUID(),scope:request.scope,key:request.key,fingerprint:request.fingerprint,token,status:"in-progress",result:null,createdAt:sql`UTC_TIMESTAMP(3)`});return {outcome:"acquired",token}}catch(error){if(deadlock(error)&&attempt<5)continue;if(!duplicate(error))throw error;const existing=await this.existing(request.scope,request.key);if(!existing){if(vanished<VANISHED_RETRIES){vanished++;continue}throw error}const resolved=await this.resolveExistingSafely(request,existing);if(resolved)return resolved;const takeoverToken=crypto.randomUUID();const changed=await this.db.update(this.table).set({token:takeoverToken,createdAt:sql`UTC_TIMESTAMP(3)`}).where(sql`scope=${request.scope} AND \`key\`=${request.key} AND fingerprint=${request.fingerprint} AND status='in-progress' AND created_at<TIMESTAMPADD(MICROSECOND,${-leaseDurationMs}*1000,UTC_TIMESTAMP(3))`);if(getMySqlAffectedRows(changed)===1)return {outcome:"acquired",token:takeoverToken};const current=await this.existing(request.scope,request.key);if(!current){if(vanished<VANISHED_RETRIES){vanished++;continue}return {outcome:"in-progress"}}return await this.resolveExistingSafely(request,current)??{outcome:"in-progress"}}}}
  /**
   * Deletes up to `limit` completed reservations older than `completedTtlMs` and in-progress reservations idle for
   * `abandonedTtlMs`, by the database clock. InnoDB evaluates the condition on each row as it locks it, so a reservation
   * renewed, taken over or completed meanwhile is kept. A deadlock with a concurrent acquire is retried.
   */
  async prune(request:IdempotencyPruneRequest):Promise<IdempotencyPruneResult>{
    const {completedTtlMs,abandonedTtlMs,limit}=validateIdempotencyPrune(request)
    const expired=sql`((status='completed' AND completed_at<TIMESTAMPADD(MICROSECOND,${-completedTtlMs}*1000,UTC_TIMESTAMP(3))) OR (status='in-progress' AND created_at<TIMESTAMPADD(MICROSECOND,${-abandonedTtlMs}*1000,UTC_TIMESTAMP(3))))`
    for(let attempt=0;;attempt++){
      try{
        // MySQL takes ORDER BY and LIMIT on a single-table DELETE; ordering by the key keeps the statement deterministic.
        // The limit is a validated integer, inlined because server-side prepared LIMIT parameters reject some numeric types.
        const unheld=sql.raw(notHeld(mysqlHoldTables(getTableConfig(this.table as never).schema),{scope:"scope"}))
        const result=await this.db.delete(this.table).where(sql`${expired} AND ${unheld} ORDER BY scope, \`key\` LIMIT ${sql.raw(String(limit))}`)
        return {deleted:getMySqlAffectedRows(result)}
      }catch(error){if(deadlock(error)&&attempt<PRUNE_DEADLOCK_RETRIES)continue;throw error}
    }
  }
  async renew(lease:{scope:string;key:string;fingerprint:string;token:string;leaseDurationMs?:number}){validateLeaseDuration(lease.leaseDurationMs);const result=await this.db.update(this.table).set({createdAt:sql`UTC_TIMESTAMP(3)`}).where(sql`scope=${lease.scope} AND \`key\`=${lease.key} AND fingerprint=${lease.fingerprint} AND token=${lease.token} AND status='in-progress'`);if(getMySqlAffectedRows(result)!==1)throw new ConflictError("Idempotency lease renewal lost ownership")}
  async markCommittedInTransaction(item:IdempotencyCommitItem,persistence:PersistenceProvider){const db=mySqlSessions.resolve(persistence);const result=await db.update(this.table).set({status:"business-committed",result:null,resourceEntity:item.resource?.entity??null,resourceId:item.resource?.id??null,resourceVersion:item.resource?.version==null?null:encodeResourceVersion(item.resource.version),pendingInvalidations:serializeInvalidations(item.invalidations),completedAt:sql`UTC_TIMESTAMP(3)`}).where(sql`scope=${item.scope} AND \`key\`=${item.key} AND fingerprint=${item.fingerprint} AND token=${item.token} AND status='in-progress'`);if(getMySqlAffectedRows(result)!==1)throw new ConflictError("Idempotency ownership was lost before the mutation committed")}
  async complete(completion:IdempotencyCompletion<TResult>){const result=await this.db.update(this.table).set({status:"completed",result:resultValue(completion.result) as never,pendingInvalidations:null,finalizerClaimOwner:null,finalizerClaimToken:null,finalizerClaimExpiresAt:null,completedAt:sql`UTC_TIMESTAMP(3)`}).where(sql`scope=${completion.scope} AND \`key\`=${completion.key} AND fingerprint=${completion.fingerprint} AND token=${completion.token} AND status='business-committed'`);if(getMySqlAffectedRows(result)!==1)throw new ConflictError("Idempotency completion lost ownership")}
  /** Releases an uncommitted reservation this caller still owns; committed receipts are never touched. */
  async abandon(lease:IdempotencyLease){await this.db.delete(this.table).where(sql`scope=${lease.scope} AND \`key\`=${lease.key} AND fingerprint=${lease.fingerprint} AND token=${lease.token} AND status='in-progress'`)}
  async claimPendingInvalidations(args:{limit?:number;claimOwner:string;leaseMs:number;claimToken?:string}):Promise<ClaimedPendingInvalidation[]>{const leaseMs=validateLeaseDuration(args.leaseMs);const limit=resolveLeaseLimit(args.limit);validateLeaseOwner(args.claimOwner);const claimToken=args.claimToken??crypto.randomUUID();const rows=await this.db.select().from(this.table).where(sql`status='business-committed' AND pending_invalidations IS NOT NULL AND (finalizer_claim_expires_at IS NULL OR finalizer_claim_expires_at<UTC_TIMESTAMP(3))`).limit(limit);const claimed:ClaimedPendingInvalidation[]=[];for(const raw of rows){const row=raw as Record<string,unknown>;let invalidations:string[];let replayResult:unknown;try{invalidations=parseInvalidations(row.pendingInvalidations);replayResult=rowJson(row.result)}catch{await this.poison(row);continue}const result=await this.db.update(this.table).set({finalizerClaimOwner:args.claimOwner,finalizerClaimToken:claimToken,finalizerClaimExpiresAt:sql`TIMESTAMPADD(MICROSECOND,${leaseMs}*1000,UTC_TIMESTAMP(3))`}).where(sql`scope=${row.scope} AND \`key\`=${row.key} AND token=${row.token} AND status='business-committed' AND pending_invalidations IS NOT NULL AND (finalizer_claim_expires_at IS NULL OR finalizer_claim_expires_at<UTC_TIMESTAMP(3))`);if(getMySqlAffectedRows(result)===1)claimed.push({scope:String(row.scope),key:String(row.key),fingerprint:String(row.fingerprint),token:String(row.token),invalidations,result:replayResult,claimToken,claimOwner:args.claimOwner})}return claimed}
  async ackClaimedInvalidation(request:{scope:string;key:string;fingerprint:string;token:string;claimToken:string}){const result=await this.db.update(this.table).set({pendingInvalidations:null,finalizerClaimOwner:null,finalizerClaimToken:null,finalizerClaimExpiresAt:null}).where(sql`scope=${request.scope} AND \`key\`=${request.key} AND fingerprint=${request.fingerprint} AND token=${request.token} AND finalizer_claim_token=${request.claimToken} AND status='business-committed' AND finalizer_claim_expires_at>UTC_TIMESTAMP(3)`);if(getMySqlAffectedRows(result)!==1)throw new ConflictError("Idempotency invalidation claim was lost")}
  async completeClaimedInvalidation(completion:IdempotencyCompletion<TResult>&{claimToken:string}){const result=await this.db.update(this.table).set({status:"completed",result:resultValue(completion.result) as never,pendingInvalidations:null,finalizerClaimOwner:null,finalizerClaimToken:null,finalizerClaimExpiresAt:null,completedAt:sql`UTC_TIMESTAMP(3)`}).where(sql`scope=${completion.scope} AND \`key\`=${completion.key} AND fingerprint=${completion.fingerprint} AND token=${completion.token} AND finalizer_claim_token=${completion.claimToken} AND status='business-committed' AND finalizer_claim_expires_at>UTC_TIMESTAMP(3)`);if(getMySqlAffectedRows(result)!==1)throw new ConflictError("Idempotency invalidation claim was lost")}

  static { explainMissingDomain(this.prototype, "mysql") }
}
export const createDrizzleMySqlIdempotencyStore=<TResult>(db:MySqlDatabaseLike,table:AnyMySqlTable)=>new DrizzleMySqlIdempotencyStore<TResult>(db,table)
