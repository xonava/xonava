import type {AnyMySqlTable} from "drizzle-orm/mysql-core"
import type { AuditRecord, AuditSealer, AuditSink, AuditSinkFactory } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type {MySqlDatabaseLike} from "./drizzleRepository"
import {mySqlSessions} from "./mysqlSessions"
import { auditReasonColumns, sealedAuditColumns } from "../drizzle-shared/auditSeal"

/** The framework hands audit values over as frozen, prototype-less objects; Drizzle's parameter check needs ordinary ones. */
const plainJson=<T>(value:T):T=>value===null||value===undefined?value:structuredClone(value)

export class DrizzleMySqlAuditSink implements AuditSink{
  constructor(private readonly db:MySqlDatabaseLike,private readonly table:AnyMySqlTable,private readonly sealer?:AuditSealer){}
  async write(record:AuditRecord){await this.db.insert(this.table).values({id:record.id,createdAt:record.occurredAt,tenantId:record.tenantId,action:record.action,resourceType:record.resourceType,resourceId:record.resourceId,actorId:record.actor.id,actorType:record.actor.kind,oldValue:plainJson(record.oldValue),newValue:plainJson(record.newValue),metadata:plainJson(record.metadata)??null,...auditReasonColumns(this.table,record),...(await sealedAuditColumns(this.sealer,record))})}
}
export const createDrizzleMySqlAuditSinkFactory=(table:AnyMySqlTable,sealer?:AuditSealer):AuditSinkFactory=>({create:(persistence:PersistenceProvider)=>new DrizzleMySqlAuditSink(mySqlSessions.resolve(persistence),table,sealer)})
