import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import type {Pool,PoolConnection} from "mysql2/promise"
import {uuidv7} from "uuidv7"
import type { InboxKey, InboxRecord, LeaseResourceKey, OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import {FencedInboxStore,FencedOutboxStore,assertDeliveryPruneSpec,deliveryPruneCutoff,type AtomicRecordBackend,type DeliveryDueSpec,type DeliveryListSpec,type DeliveryPruneSpec} from "../drizzle-shared/fencedDeliveryStateMachine"
import {FencedLeaseStore,type AtomicLeaseBackend,type StoredLease} from "../drizzle-shared/fencedLeaseStore"
import {mysqlQualifiedTable,resolveMySqlTableNames,type MySqlTableOptions} from "./mysqlIdentifiers"

const parsed=<T>(value:unknown):T|null=>value===null||value===undefined?null:typeof value==="string"?JSON.parse(value) as T:value as T
const retryable=(error:unknown)=>{const value=error as {errno?:number;code?:string};return value.errno===1213||value.errno===1205||value.code==="ER_LOCK_DEADLOCK"||value.code==="ER_LOCK_WAIT_TIMEOUT"}
/** Longest random wait before a retry. Without one, transactions that deadlocked together start again together. */
const MAX_RETRY_DELAY_MS=100
const withTransactionRetry=async<T>(pool:Pick<Pool,"getConnection">,work:(connection:PoolConnection)=>Promise<T>):Promise<T>=>{
  for(let attempt=0;;attempt++){
    const connection=await pool.getConnection()
    try{await connection.beginTransaction();const result=await work(connection);await connection.commit();return result}
    catch(error){await connection.rollback();if(attempt>=12||!retryable(error))throw error}
    finally{connection.release()}
    await new Promise(resolve=>setTimeout(resolve,Math.random()*Math.min(2**attempt,MAX_RETRY_DELAY_MS)))
  }
}
/** Insert-then-lock rounds tried before giving up. */
const LOCK_ATTEMPTS=3
/**
 * The database clock as epoch milliseconds, computed from UTC_TIMESTAMP so neither the session `time_zone` nor the driver's
 * `timezone` option (which converts DATETIME values to Dates) can shift it.
 */
const DB_NOW_MS="CAST(TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',UTC_TIMESTAMP(3)) DIV 1000 AS UNSIGNED)"
const databaseInstant=(value:unknown)=>new Date(Number(value))
const affected=(result:unknown)=>(result as {affectedRows?:number}).affectedRows??0
export class MySqlAtomicRecordBackend<TKey,TRecord> implements AtomicRecordBackend<TKey,TRecord>{
  readonly transactional=true
  private readonly database:string|undefined
  private readonly table:string
  /** @param options.database optional database (MySQL schema) qualifier for `table`. */
  constructor(private readonly pool:Pick<Pool,"getConnection">,table:string,private readonly encodeKey:(key:TKey)=>string,options:{database?:string}={}){this.table=mysqlQualifiedTable(table,options.database);this.database=options.database}
  async read(key:TKey):Promise<TRecord|null>{const connection=await this.pool.getConnection();try{const [rows]=await connection.query(`SELECT record FROM ${this.table} WHERE record_key=?`,[this.encodeKey(key)]);return parsed<TRecord>((rows as {record:unknown}[])[0]?.record)}finally{connection.release()}}
  async readMany(keys:readonly TKey[]):Promise<readonly (TRecord|null)[]>{if(keys.length===0)return [];const encoded=keys.map(key=>this.encodeKey(key));const connection=await this.pool.getConnection();try{const [rows]=await connection.query(`SELECT record_key,record FROM ${this.table} WHERE record_key IN (?)`,[encoded]);const byKey=new Map((rows as {record_key:string;record:unknown}[]).map(row=>[row.record_key,parsed<TRecord>(row.record)]));return encoded.map(key=>byKey.get(key)??null)}finally{connection.release()}}
  async list(spec:DeliveryListSpec):Promise<readonly {readonly key:string;readonly record:TRecord}[]>{
    const where=["record IS NOT NULL"];const values:unknown[]=[]
    if(spec.state!==undefined){where.push("JSON_UNQUOTE(JSON_EXTRACT(record,'$.state'))=?");values.push(spec.state)}
    if(spec.scopeId!==undefined){where.push("JSON_UNQUOTE(JSON_EXTRACT(record,'$.scopeId'))=?");values.push(spec.scopeId)}
    if(spec.after!==undefined){where.push("record_key>?");values.push(spec.after)}
    const connection=await this.pool.getConnection()
    try{
      // The limit is a validated integer (inlined for prepared statements).
      const [rows]=await connection.query(`SELECT record_key,record FROM ${this.table} WHERE ${where.join(" AND ")} ORDER BY record_key LIMIT ${Math.trunc(spec.limit)}`,values)
      return (rows as {record_key:string;record:unknown}[]).map(row=>({key:String(row.record_key),record:parsed<TRecord>(row.record) as TRecord}))
    }finally{connection.release()}
  }
  /** Due records, oldest first. One index range per open state (`atomic_records_due_idx`, 0016) read in index order and merged: MySQL cannot order one scan across two index prefixes. */
  async listDue(spec:DeliveryDueSpec):Promise<readonly {readonly key:string;readonly record:TRecord}[]>{
    const connection=await this.pool.getConnection()
    try{
      const rows:{record_key:string;record:unknown;record_next_attempt_at:string}[]=[]
      for(const state of ["pending","retry_scheduled"]){
        const [found]=await connection.query(`SELECT record_key,record,record_next_attempt_at FROM ${this.table} WHERE record_state=? AND record_next_attempt_at<=? ORDER BY record_next_attempt_at,record_key LIMIT ${Math.trunc(spec.limit)}`,[state,spec.nowIso])
        rows.push(...(found as typeof rows))
      }
      const order=(left:string,right:string)=>left<right?-1:left>right?1:0
      rows.sort((left,right)=>order(String(left.record_next_attempt_at),String(right.record_next_attempt_at))||order(String(left.record_key),String(right.record_key)))
      return rows.slice(0,spec.limit).map(row=>({key:String(row.record_key),record:parsed<TRecord>(row.record) as TRecord}))
    }finally{connection.release()}
  }
  async transact<TResult>(key:TKey,transition:Parameters<AtomicRecordBackend<TKey,TRecord>["transact"]>[1]):Promise<TResult>{
    const recordKey=this.encodeKey(key)
    return withTransactionRetry(this.pool,async connection=>{
      // Lock the row. Locking a row that is not there locks the gap around it (REPEATABLE READ), and two transactions that hold one gap
      // block each other's insert into it, so the gap is given back before the placeholder is inserted. ON DUPLICATE KEY takes the
      // exclusive lock at once; INSERT IGNORE would share it and deadlock when two callers upgrade.
      let current:{record:unknown}|undefined
      for(let attempt=0;current===undefined;attempt++){
        const [rows]=await connection.query(`SELECT record FROM ${this.table} WHERE record_key=? FOR UPDATE`,[recordKey])
        current=(rows as {record:unknown}[])[0]
        if(current!==undefined)break
        if(attempt===LOCK_ATTEMPTS)throw new Error("Atomic-record row could not be locked")
        await connection.rollback()
        await connection.beginTransaction()
        await connection.query(`INSERT INTO ${this.table}(record_key,record,revision) VALUES(?,NULL,0) ON DUPLICATE KEY UPDATE record_key=record_key`,[recordKey])
      }
      const [times]=await connection.query(`SELECT ${DB_NOW_MS} now`)
      const now=databaseInstant((times as {now:unknown}[])[0]!.now)
      const outcome=await transition(parsed<TRecord>(current.record),now,uuidv7,connection)
      const [updated]=await connection.query(`UPDATE ${this.table} SET record=?,revision=revision+1 WHERE record_key=?`,[JSON.stringify(outcome.record),recordKey])
      if(affected(updated)!==1)throw new Error("Atomic-record row vanished while locked")
      return outcome.result as TResult
    })
  }
  /**
   * Deletes up to `spec.limit` records in `spec.state` whose `spec.timeField` is older than `spec.ttlMs` by the database
   * clock. InnoDB checks the condition on each row as it locks it, so a record changed by a concurrent transition is kept.
   */
  async prune(spec:DeliveryPruneSpec):Promise<number>{
    assertDeliveryPruneSpec(spec)
    return withTransactionRetry(this.pool,async connection=>{
      const {cutoff,timeColumn}=await this.pruneSelection(connection,spec)
      const [result]=await connection.query(`DELETE FROM ${this.table} WHERE record_state=? AND ${timeColumn}<? AND ${notHeld(mysqlHoldTables(this.database),"any")} ORDER BY record_state, ${timeColumn}, record_key LIMIT ${spec.limit}`,[spec.state,cutoff])
      return affected(result)
    })
  }
  /** The selection of a prune: the cutoff by the database clock and the time column. The state and time field are read through the virtual columns of 0015 (the same JSON_UNQUOTE(JSON_EXTRACT(...)) values), so the (state, time) index serves the prune and its dry-run count. */
  private async pruneSelection(connection:{query(sql:string,values?:unknown[]):Promise<unknown>},spec:DeliveryPruneSpec):Promise<{cutoff:string;timeColumn:string}>{
    const [times]=await connection.query(`SELECT ${DB_NOW_MS} now`) as unknown as [{now:unknown}[]]
    const cutoff=deliveryPruneCutoff(databaseInstant(times[0]!.now),spec.ttlMs)
    return {cutoff,timeColumn:spec.timeField==="publishedAt"?"record_published_at":"record_processed_at"}
  }
  /** Dry run: how many records `prune` would select now, at most `cap`; reads only, takes no lock. */
  async countPrunable(spec:DeliveryPruneSpec,cap:number):Promise<number>{
    assertDeliveryPruneSpec(spec)
    const connection=await this.pool.getConnection()
    try{
      const {cutoff,timeColumn}=await this.pruneSelection(connection,spec)
      const [rows]=await connection.query(`SELECT COUNT(*) n FROM (SELECT 1 FROM ${this.table} WHERE record_state=? AND ${timeColumn}<? AND ${notHeld(mysqlHoldTables(this.database),"any",false)} LIMIT ${Math.trunc(cap)}) selected`,[spec.state,cutoff]) as unknown as [Array<{n:unknown}>]
      return Number(rows[0]?.n)
    }finally{connection.release()}
  }

  static { explainMissingDomain(this.prototype, "mysql") }
}
export class MySqlAtomicLeaseBackend implements AtomicLeaseBackend{private readonly table:string;/** @param options.database optional database (MySQL schema) qualifier for `table`. */constructor(private readonly pool:Pick<Pool,"getConnection">,table="leases",options:{database?:string}={}){this.table=mysqlQualifiedTable(table,options.database)}private key(resource:LeaseResourceKey){return `${resource.scopeId}:${resource.namespace}:${resource.resourceId}`}async transition<T>(resource:LeaseResourceKey,change:Parameters<AtomicLeaseBackend["transition"]>[1]):Promise<T>{const key=this.key(resource);return withTransactionRetry(this.pool,async connection=>{await connection.query(`INSERT INTO ${this.table}(resource_key,lease,revision) VALUES(?,NULL,0) ON DUPLICATE KEY UPDATE resource_key=resource_key`,[key]);const [rows]=await connection.query(`SELECT lease FROM ${this.table} WHERE resource_key=? FOR UPDATE`,[key]);const [times]=await connection.query(`SELECT ${DB_NOW_MS} now`);const outcome=change(parsed<StoredLease>((rows as {lease:unknown}[])[0]?.lease),databaseInstant((times as {now:unknown}[])[0]!.now),uuidv7);await connection.query(`UPDATE ${this.table} SET lease=?,revision=revision+1 WHERE resource_key=?`,[outcome.lease===null?null:JSON.stringify(outcome.lease),key]);return outcome.result as T})}async read(resource:LeaseResourceKey):Promise<{lease:StoredLease|null;backendNow:Date}>{const connection=await this.pool.getConnection();try{const [rows]=await connection.query(`SELECT (SELECT lease FROM ${this.table} WHERE resource_key=?) lease,${DB_NOW_MS} now`,[this.key(resource)]);const row=(rows as {lease:unknown;now:unknown}[])[0]!;return {lease:parsed<StoredLease>(row.lease),backendNow:databaseInstant(row.now)}}finally{connection.release()}}
  static{explainMissingDomain(this.prototype,"mysql")}
}
const inboxKey=(key:InboxKey)=>`${key.scopeId}:${key.consumerKey}:${key.messageId}`
const outboxKey=(key:OutboxDeliveryKey)=>`${key.scopeId}:${key.messageId}`
/** Production table names for the inbox/outbox delivery records and fenced leases. */
export const MYSQL_ATOMIC_RECORD_TABLES=Object.freeze({atomicRecords:"atomic_records"})
export const MYSQL_LEASE_TABLES=Object.freeze({leases:"leases"})
export type MySqlAtomicRecordStoreOptions=MySqlTableOptions<keyof typeof MYSQL_ATOMIC_RECORD_TABLES>
export type MySqlLeaseStoreOptions=MySqlTableOptions<keyof typeof MYSQL_LEASE_TABLES>
const recordTable=(tableOrOptions:string|MySqlAtomicRecordStoreOptions)=>{const {database,tables}=resolveMySqlTableNames(MYSQL_ATOMIC_RECORD_TABLES,typeof tableOrOptions==="string"?{tables:{atomicRecords:tableOrOptions}}:tableOrOptions);return {table:tables.atomicRecords,options:database===undefined?{}:{database}}}
const leaseTable=(tableOrOptions:string|MySqlLeaseStoreOptions)=>{const {database,tables}=resolveMySqlTableNames(MYSQL_LEASE_TABLES,typeof tableOrOptions==="string"?{tables:{leases:tableOrOptions}}:tableOrOptions);return {table:tables.leases,options:database===undefined?{}:{database}}}
/** @param tableOrOptions a table name or `{database?, tables?: {atomicRecords?}}`. */
export const createMySqlInboxStore=(pool:Pool,tableOrOptions:string|MySqlAtomicRecordStoreOptions="atomic_records")=>{const {table,options}=recordTable(tableOrOptions);return new FencedInboxStore(new MySqlAtomicRecordBackend<InboxKey,InboxRecord>(pool,table,inboxKey,options))}
/** @param tableOrOptions a table name or `{database?, tables?: {atomicRecords?}}`. */
export const createMySqlOutboxStore=(pool:Pool,tableOrOptions:string|MySqlAtomicRecordStoreOptions="atomic_records")=>{const {table,options}=recordTable(tableOrOptions);return new FencedOutboxStore(new MySqlAtomicRecordBackend<OutboxDeliveryKey,OutboxDeliveryRecord>(pool,table,outboxKey,options))}
/** @param tableOrOptions a table name or `{database?, tables?: {leases?}}`. */
export const createMySqlLeaseStore=(pool:Pool,tableOrOptions:string|MySqlLeaseStoreOptions="leases")=>{const {table,options}=leaseTable(tableOrOptions);return new FencedLeaseStore(new MySqlAtomicLeaseBackend(pool,table,options))}
export type MySqlTransaction=PoolConnection
