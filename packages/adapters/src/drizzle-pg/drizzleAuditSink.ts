import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import type { AuditRecord, AuditSealer, AuditSink, AuditSinkFactory } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { ConfigurationError } from "@xonava/core/domain"
import type { DrizzleSessionLike } from "./drizzleRepository"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import { pgRawDatabases, pgSessions } from "./pgSessions"
import { queueAuditLink, refuseUnlinkable, type AuditInlineTables } from "../drizzle-shared/auditInline"
import { pgAuditInlineDialect } from "./pgAuditInline"
import { auditReasonColumns, sealedAuditColumns } from "../drizzle-shared/auditSeal"

export class DrizzleAuditSink implements AuditSink {
  constructor(
    private readonly db: DrizzleSessionLike,
    private readonly table: AnyPgTable,
    private readonly sealer?: AuditSealer,
    private readonly inline?: AuditInlineTables,
    /** The open transaction `db` writes in; without one a record cannot be linked with its write. */
    private readonly transaction?: object,
  ) {}

  get linksInTransaction(): boolean { return this.sealer !== undefined && this.inline !== undefined && this.transaction !== undefined }


  async write(record: AuditRecord): Promise<void> {
    refuseUnlinkable(record, this.linksInTransaction)
    await this.db.insert(this.table).values({
      id: record.id,
      createdAt: record.occurredAt,
      tenantId: record.tenantId,
      action: record.action,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      actorId: record.actor.id,
      actorType: record.actor.kind,
      // Impersonation is authority provenance, never a Principal field.
      impersonatedByAdminId: null,
      oldValue: record.oldValue ? JSON.stringify(record.oldValue) : null,
      newValue: record.newValue ? JSON.stringify(record.newValue) : null,
      metadata: record.metadata ? JSON.stringify(record.metadata) : null,
      ...auditReasonColumns(this.table, record),
      ...(await sealedAuditColumns(this.sealer, record)),
    })
    if (record.link === "transaction") queueAuditLink(this.transaction!, pgAuditInlineDialect, this.table, this.inline!, record)
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}

export function createDrizzleAuditSinkFactory(
  table: AnyPgTable,
  sealer?: AuditSealer,
  /** Lets `audit.link: "transaction"` operations link in their transaction. Needs the sealer. */
  inline?: AuditInlineTables,
): AuditSinkFactory {
  if (inline !== undefined && sealer === undefined) throw new ConfigurationError("Inline audit linking needs a sealer. Fix: pass createAuditSealer(keyring) with the inline chain tables.")
  return {
    create(persistence: PersistenceProvider) {
      const session = pgSessions.resolve(persistence)
      const raw = inline === undefined ? undefined : pgRawDatabases.resolve(persistence)
      return new DrizzleAuditSink(session, table, sealer, inline, raw?.inTransaction ? raw.db : undefined)
    },
  }
}
