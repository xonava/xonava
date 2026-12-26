import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import type {AnyMySqlTable} from "drizzle-orm/mysql-core"
import type { AuditRecord, AuditSealer, AuditSink, AuditSinkFactory } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type {MySqlDatabaseLike} from "./drizzleRepository"
import {mySqlSessions,mySqlTransactionScopes} from "./mysqlSessions"
import { ConfigurationError } from "@xonava/core/domain"
import { queueAuditLink, refuseUnlinkable, type AuditInlineTables } from "../drizzle-shared/auditInline"
import { mySqlAuditInlineDialect } from "./mysqlAuditInline"
import { auditReasonColumns, sealedAuditColumns } from "../drizzle-shared/auditSeal"

/** The framework hands audit values over as frozen, prototype-less objects; Drizzle's parameter check needs ordinary ones. */
const plainJson=<T>(value:T):T=>value===null||value===undefined?value:structuredClone(value)

export class DrizzleMySqlAuditSink implements AuditSink{
  constructor(private readonly db:MySqlDatabaseLike,private readonly table:AnyMySqlTable,private readonly sealer?:AuditSealer,private readonly inline?:AuditInlineTables){}
  get linksInTransaction():boolean{return this.sealer!==undefined&&this.inline!==undefined&&mySqlTransactionScopes.has(this.db)}
  async write(record:AuditRecord){refuseUnlinkable(record,this.linksInTransaction);await this.db.insert(this.table).values({id:record.id,createdAt:record.occurredAt,tenantId:record.tenantId,action:record.action,resourceType:record.resourceType,resourceId:record.resourceId,actorId:record.actor.id,actorType:record.actor.kind,oldValue:plainJson(record.oldValue),newValue:plainJson(record.newValue),metadata:plainJson(record.metadata)??null,...auditReasonColumns(this.table,record),...(await sealedAuditColumns(this.sealer,record))});if(record.link==="transaction")queueAuditLink(this.db,mySqlAuditInlineDialect,this.table,this.inline!,record)}

  static { explainMissingDomain(this.prototype, "mysql") }
}
export const createDrizzleMySqlAuditSinkFactory=(table:AnyMySqlTable,sealer?:AuditSealer,inline?:AuditInlineTables):AuditSinkFactory=>{
  if(inline!==undefined&&sealer===undefined)throw new ConfigurationError("Inline audit linking needs a sealer. Fix: pass createAuditSealer(keyring) with the inline chain tables.")
  return {create:(persistence:PersistenceProvider)=>new DrizzleMySqlAuditSink(mySqlSessions.resolve(persistence),table,sealer,inline)}
}
