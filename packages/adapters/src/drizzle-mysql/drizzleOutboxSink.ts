import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sealedOutboxColumns } from "../drizzle-shared/outboxSeal"
import type { OutboxSealer } from "@xonava/core/events"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { auditNotHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import {outboxProvenanceColumn} from "../drizzle-shared/outbox"
import {and,eq,or,getTableColumns,sql,type AnyColumn} from "drizzle-orm"
import type {AnyMySqlTable} from "drizzle-orm/mysql-core"
import {ConfigurationError} from "@xonava/core/domain"
import type { OutboxRecord, OutboxSink, OutboxSinkFactory, OutboxTableRetentionPort } from "@xonava/core/events"
import {OutboxTableRetention,type OutboxTableRetentionOptions} from "../drizzle-shared/outboxTableRetention"
import {getMySqlAffectedRows} from "./mysqlUtils"
import type { PersistenceProvider } from "@xonava/core/persistence"
import {assertOutboxFingerprintMatches,assertOutboxProtectedFields,fingerprintOutboxRecord} from "../drizzle-shared/outbox"
import type {MySqlDatabaseLike} from "./drizzleRepository"
import {mySqlSessions} from "./mysqlSessions"

export class DrizzleMySqlOutboxSink implements OutboxSink{
  constructor(private readonly db:MySqlDatabaseLike,private readonly table:AnyMySqlTable,private readonly mapRecord:(record:OutboxRecord)=>Record<string,unknown>,private readonly sealer?:OutboxSealer){}
  private async prepare(record:OutboxRecord){const columns=getTableColumns(this.table) as Record<string,AnyColumn>;const scopeColumn=columns.idempotencyScope??columns.tenantId;if(!scopeColumn||!columns.idempotencyKey||!columns.id||!columns.eventFingerprint)throw new ConfigurationError("MySQL outbox requires id, idempotency scope, idempotency key and event fingerprint columns");const scope=record.scopeId;const fingerprint=await fingerprintOutboxRecord(record);const mapped=this.mapRecord(record);assertOutboxProtectedFields(mapped,{id:record.id,tenantId:record.tenantId,idempotencyScope:scope,idempotencyKey:record.idempotencyKey,eventFingerprint:fingerprint});return{columns,scopeColumn,keyColumn:columns.idempotencyKey,idColumn:columns.id,scope,fingerprint,values:{...mapped,...outboxProvenanceColumn(columns,record),...(await sealedOutboxColumns(this.sealer,this.table,record)),id:record.id,...(columns.tenantId?{tenantId:record.tenantId??null}:{}),...(columns.idempotencyScope?{idempotencyScope:scope}:{}),idempotencyKey:record.idempotencyKey,eventFingerprint:fingerprint}}}
  async append(record:OutboxRecord){const {columns,scopeColumn,keyColumn,idColumn,scope,fingerprint,values}=await this.prepare(record);await this.db.insert(this.table).values(values).onDuplicateKeyUpdate({set:{id:sql`${idColumn}`}});const [existing]=await this.db.select().from(this.table).where(and(eq(scopeColumn,scope),eq(keyColumn,record.idempotencyKey))).limit(1);if(!existing)throw new Error("MySQL outbox conflict row disappeared");await assertOutboxFingerprintMatches((existing as Record<string,unknown>).eventFingerprint,fingerprint,record)}
  /** One multi-row INSERT ... ON DUPLICATE KEY UPDATE id=id and one SELECT of the batch's rows, then the fingerprint check `append` applies to each record in order (two statements however many records). */
  async appendMany(records:readonly OutboxRecord[]){if(records.length===0)return;const prepared=[];for(const record of records)prepared.push(await this.prepare(record));const {columns,scopeColumn,keyColumn,idColumn}=prepared[0]!;await this.db.insert(this.table).values(prepared.map(entry=>entry.values)).onDuplicateKeyUpdate({set:{id:sql`${idColumn}`}});const rows=await this.db.select().from(this.table).where(or(...records.map(record=>and(eq(scopeColumn,record.scopeId),eq(keyColumn,record.idempotencyKey)))))as Record<string,unknown>[];const scopeProperty=columns.idempotencyScope?"idempotencyScope":"tenantId";const byKey=new Map<string,Record<string,unknown>>();for(const row of rows)byKey.set(JSON.stringify([row[scopeProperty]??null,row.idempotencyKey]),row);for(let i=0;i<records.length;i++){const record=records[i]!;const existing=byKey.get(JSON.stringify([record.scopeId,record.idempotencyKey]));if(!existing)throw new Error("MySQL outbox conflict row disappeared");await assertOutboxFingerprintMatches(existing.eventFingerprint,prepared[i]!.fingerprint,record)}}

  static { explainMissingDomain(this.prototype, "mysql") }
}
export const createDrizzleMySqlOutboxSinkFactory=(table:AnyMySqlTable,mapRecord:(record:OutboxRecord)=>Record<string,unknown>,sealer?:OutboxSealer):OutboxSinkFactory=>({create:(persistence:PersistenceProvider)=>new DrizzleMySqlOutboxSink(mySqlSessions.resolve(persistence),table,mapRecord,sealer)})

const MYSQL_OUTBOX_RETENTION_DIALECT={
  label:"MySQL",
  olderThan:(column:AnyColumn,olderThanMs:number)=>sql`${column}<TIMESTAMPADD(MICROSECOND,${-olderThanMs}*1000,UTC_TIMESTAMP(3))`,
  unheld:(table:unknown)=>auditNotHeld(table,mysqlHoldTables(getTableConfig(table as never).schema)),
  affectedRows:getMySqlAffectedRows,
}
/** Deletes delivered rows of the transactional outbox table a {@link DrizzleMySqlOutboxSink} writes; see OutboxTableRetention. */
export const createDrizzleMySqlOutboxTableRetention=(db:MySqlDatabaseLike,table:AnyMySqlTable,options:OutboxTableRetentionOptions):OutboxTableRetentionPort=>explainMissingDomain(new OutboxTableRetention(db as never,table,MYSQL_OUTBOX_RETENTION_DIALECT,options),"mysql")
export type { OutboxTableRetentionOptions } from "../drizzle-shared/outboxTableRetention"
