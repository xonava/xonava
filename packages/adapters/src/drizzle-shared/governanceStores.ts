import { governanceRequestFromRow, governanceRequestRow } from "@xonava/core/governance"
import { and, asc, eq, getTableName, gt, inArray, isNotNull, isNull, or, sql, type AnyColumn, type SQL, type Table as DrizzleTable } from "drizzle-orm"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { DOCUMENT_ENVELOPE_PREFIX, type FieldEncryption } from "@xonava/core/encryption"
import { AUDIT_ERASED_TEXT, checkOutboxSeal, createOutboxSealer, sealAuditErasure, type AuditErasableField, type AuditKeyring } from "@xonava/core/events"
import type { FrameworkDataScrubber, FrameworkScrubRequest, GovernanceRequest, GovernanceRequestStore, SubjectKeyRecord, SubjectKeyStore } from "@xonava/core/governance"
import { ConfigurationError, PersistenceError } from "@xonava/core/domain"
import { FRAMEWORK_TABLE_DOMAINS, FRAMEWORK_DOMAINS, type FrameworkDatabase, type FrameworkDomain } from "./frameworkDomains"
import { outboxRowFacts } from "./outboxSeal"

type Row = Record<string, unknown>
type Table = Record<string, AnyColumn>

/** The statements of a drizzle database these stores use. */
interface Session {
  select(): { from(table: unknown): { where(condition: unknown): { limit(count: number): PromiseLike<Row[]>; orderBy(...columns: unknown[]): { limit(count: number): PromiseLike<Row[]> } } } }
  insert(table: unknown): { values(row: Row): PromiseLike<unknown> }
  update(table: unknown): { set(values: Row): { where(condition: unknown): PromiseLike<unknown> } }
  delete(table: unknown): { where(condition: unknown): PromiseLike<unknown> }
}

export interface GovernanceDialect {
  readonly database: FrameworkDatabase
  affectedRows(result: unknown): number
  /** A column as text, for searching a JSON payload. */
  asText(column: AnyColumn): SQL
}

const MAX_SUBJECT_REQUESTS = 1_000

export function drizzleGovernanceRequestStore(db: unknown, table: unknown, dialect: GovernanceDialect): GovernanceRequestStore {
  const session = db as Session
  const t = table as Table
  return Object.freeze({
    async insert(request: GovernanceRequest) { await session.insert(table).values(governanceRequestRow(request)) },
    async get(tenantId: string, id: string) {
      const row = (await session.select().from(table).where(and(eq(t.tenantId!, tenantId), eq(t.id!, id))).limit(1))[0]
      if (row === undefined) return undefined
      return governanceRequestFromRow(row)
    },
    async ofSubject(tenantId: string, subjectType: string, subjectId: string) {
      const rows = await session.select().from(table).where(and(eq(t.tenantId!, tenantId), eq(t.subjectType!, subjectType), eq(t.subjectId!, subjectId))).orderBy(asc(t.id!)).limit(MAX_SUBJECT_REQUESTS + 1)
      if (rows.length > MAX_SUBJECT_REQUESTS) throw new PersistenceError("A subject has more governance requests than can be handled at once")
      return rows.map(governanceRequestFromRow)
    },
    async update(next: GovernanceRequest) {
      const { id, tenantId, state, revision, progress, updatedAt } = governanceRequestRow(next)
      return dialect.affectedRows(await session.update(table).set({ state, revision, progress, updatedAt }).where(and(eq(t.id!, id), eq(t.tenantId!, tenantId), eq(t.revision!, (revision as number) - 1)))) === 1
    },
  })
}

export function drizzleSubjectKeyStore(db: unknown, table: unknown, dialect: GovernanceDialect): SubjectKeyStore {
  const session = db as Session
  const t = table as Table
  const at = (tenantId: string, subjectType: string, subjectId: string) => and(eq(t.tenantId!, tenantId), eq(t.subjectType!, subjectType), eq(t.subjectId!, subjectId))
  const get = async (tenantId: string, subjectType: string, subjectId: string): Promise<SubjectKeyRecord | undefined> => {
    const row = (await session.select().from(table).where(at(tenantId, subjectType, subjectId)).limit(1))[0]
    return row === undefined ? undefined : { tenantId, subjectType, subjectId, wrappedBy: (row.wrappedBy as string | null) ?? null, wrapped: (row.wrapped as string | null) ?? null }
  }
  return Object.freeze({
    get,
    async create(record: SubjectKeyRecord) {
      try {
        await session.insert(table).values({ ...record })
        return record
      } catch (error) {
        const stored = await get(record.tenantId, record.subjectType, record.subjectId)
        if (stored === undefined) throw error
        return stored
      }
    },
    async destroy(tenantId: string, subjectType: string, subjectId: string) {
      const clear = () => session.update(table).set({ wrappedBy: null, wrapped: null }).where(at(tenantId, subjectType, subjectId))
      if (dialect.affectedRows(await clear()) > 0) return
      try {
        await session.insert(table).values({ tenantId, subjectType, subjectId, wrappedBy: null, wrapped: null })
      } catch (error) {
        // A writer created the key between the two statements: clear it.
        if (dialect.affectedRows(await clear()) === 0 && (await get(tenantId, subjectType, subjectId))?.wrapped !== null) throw error
      }
    },
  })
}

/**
 * The framework tables a scrub rewrites. Give every table of the domains the database holds: a scrub reads `schemaVersion`, leaves out
 * the tables of domains that are not recorded there, and refuses to run when a recorded domain's table is missing here.
 */
export interface GovernanceScrubTables {
  /** The table that records the domains (`schemaVersion` of the framework schema). */
  readonly schemaVersion: object
  readonly audit?: object
  readonly outbox?: object
  readonly idempotency?: object
  readonly jobs?: object
  readonly temporalHeads?: object
  readonly temporalRevisions?: object
  readonly temporalSnapshots?: object
  readonly approvals?: object
  readonly approvalDecisions?: object
  readonly webhookDeliveries?: object
  /** Notifications to the subject, about one of their resources, or naming one of the terms. They are deleted, so none is sent any more. */
  readonly notifications?: object
  readonly notificationPreferences?: object
  readonly serviceAccounts?: object
  readonly apiKeys?: object
}

type ScrubTables = Omit<GovernanceScrubTables, "schemaVersion">

export interface GovernanceScrubberOptions {
  /** Needed to rewrite sealed audit records. */
  readonly auditKeyring?: AuditKeyring
  /** The approval service's `fieldEncryption`, needed when it has one: its stored inputs can be searched only opened. */
  readonly fieldEncryption?: FieldEncryption
}

/** The domain each table of a scrub belongs to. */
const SCRUBBED: Readonly<Record<Exclude<keyof GovernanceScrubTables, "schemaVersion">, FrameworkDomain>> = {
  audit: "audit", outbox: "events", idempotency: "idempotency", jobs: "jobs",
  temporalHeads: "temporal", temporalRevisions: "temporal", temporalSnapshots: "temporal",
  approvals: "approvals", approvalDecisions: "approvals", webhookDeliveries: "webhooks",
  notifications: "notifications", notificationPreferences: "notifications",
  serviceAccounts: "machine-identity", apiKeys: "machine-identity",
}

/** Ids per statement, so one statement stays below D1's 100 bound values. */
const CHUNK = 5
const PAGE = 100

const chunks = <T>(values: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size))

/** The JSON text of a term as a LIKE pattern, with `!` as the escape character. */
const pattern = (term: string): string => `%${JSON.stringify(term).replace(/[!%_]/g, "!$&")}%`

/**
 * Removes a subject's values from the framework's own tables: audit values (through erasure receipts, so the chain still
 * verifies), outbox, idempotency and job payloads, and temporal history. It checks no hold: the caller holds the shield.
 */
export function drizzleFrameworkScrubber(db: unknown, given: GovernanceScrubTables, dialect: GovernanceDialect, options: GovernanceScrubberOptions = {}): FrameworkDataScrubber {
  return Object.freeze({
    scrub: async (request: FrameworkScrubRequest) => scrubberOf(db, await recordedTables(db as Session, given, dialect.database), dialect, options).scrub(request),
  })
}

/** The given tables without the ones of domains this database does not record. Only the record decides; a failed read stops the scrub. */
async function recordedTables(session: Session, given: GovernanceScrubTables, database: FrameworkDatabase): Promise<ScrubTables> {
  const column = (given.schemaVersion as Table).migrationId!
  const rows = await session.select().from(given.schemaVersion).where(inArray(column, [...FRAMEWORK_DOMAINS])).limit(FRAMEWORK_DOMAINS.length)
  const recorded = new Set(rows.map((row) => String(row.migrationId)))
  if (recorded.size === 0) throw new ConfigurationError("The framework scrubber found no recorded domain in the schema version table, so it cannot tell which tables exist. Fix: run `xonava migrate apply --yes` with this version first.")
  const tables: Record<string, object> = {}
  for (const [name, domain] of Object.entries(SCRUBBED) as [keyof typeof SCRUBBED, FrameworkDomain][]) {
    const table = given[name]
    if (table === undefined) {
      if (recorded.has(domain)) throw new ConfigurationError(`The framework scrubber was not given the table ${name}, but this database holds the domain ${domain}, so a subject's data there would stay. Fix: pass ${name} in its tables.`)
    } else if (recorded.has(domain) || !FRAMEWORK_TABLE_DOMAINS[database].has(getTableName(table as DrizzleTable))) {
      // A table under a name of the application's own is its business, not the record's.
      tables[name] = table
    }
  }
  return tables
}

function scrubberOf(db: unknown, tables: ScrubTables, dialect: GovernanceDialect, options: GovernanceScrubberOptions): FrameworkDataScrubber {
  const session = db as Session
  const contains = (column: AnyColumn, terms: readonly string[]): SQL[] => terms.map((term) => sql`${dialect.asText(column)} LIKE ${pattern(term)} ESCAPE '!'`)
  const emptied = (column: AnyColumn): unknown => (column.dataType === "string" ? "{}" : {})

  async function scrubChunk(request: FrameworkScrubRequest, resources: FrameworkScrubRequest["resources"], terms: readonly string[], counts: Record<string, number>): Promise<void> {
    const count = (name: string, changed: number) => { if (changed > 0) counts[name] = (counts[name] ?? 0) + changed }
    const scope = encodeExecutionScopeId({ kind: "tenant", tenantId: request.tenantId })
    const named = (type: AnyColumn, id: AnyColumn): SQL[] => resources.map((resource) => and(eq(type, resource.type), eq(id, resource.id))!)

    for (const [name, table] of [["temporalRevisions", tables.temporalRevisions], ["temporalSnapshots", tables.temporalSnapshots], ["temporalHeads", tables.temporalHeads]] as const) {
      if (table === undefined || resources.length === 0) continue
      const t = table as Table
      count(name, dialect.affectedRows(await session.delete(table).where(and(eq(t.scopeId!, scope), or(...named(t.entityType!, t.entityId!))))))
    }
    if (tables.outbox !== undefined) {
      const t = tables.outbox as Table
      const match = [...named(t.aggregateType!, t.aggregateId!), ...contains(t.payload!, terms)]
      const kept = sql`${dialect.asText(t.payload!)} <> '{}'`
      if (match.length > 0) {
        const where = and(eq(t.tenantId!, request.tenantId), kept, or(...match))!
        const unsealed = t.seal === undefined ? where : and(where, isNull(t.seal))
        count("outbox", dialect.affectedRows(await session.update(tables.outbox).set({ payload: emptied(t.payload!) }).where(unsealed)))
        if (t.seal !== undefined) count("outbox", await scrubSealedOutbox(tables.outbox, and(where, isNotNull(t.seal))!))
      }
    }
    if (tables.idempotency !== undefined && terms.length > 0) {
      const t = tables.idempotency as Table
      count("idempotency", dialect.affectedRows(await session.update(tables.idempotency).set({ result: emptied(t.result!) }).where(and(eq(t.scope!, scope), or(...contains(t.result!, terms))))))
    }
    if (tables.jobs !== undefined && terms.length > 0) {
      const t = tables.jobs as Table
      const holding = [t.payload!, t.resultPayload, t.metadata].filter((column): column is AnyColumn => column !== undefined)
      const set: Row = { payload: emptied(t.payload!), ...(t.resultPayload ? { resultPayload: null } : {}), ...(t.metadata ? { metadata: null } : {}) }
      count("jobs", dialect.affectedRows(await session.update(tables.jobs).set(set).where(and(eq(t.tenantId!, request.tenantId), or(...holding.flatMap((column) => contains(column, terms)))))))
    }
    if (tables.webhookDeliveries !== undefined && terms.length > 0) {
      const t = tables.webhookDeliveries as Table
      // A new generation as well as `skipped`: a job that already read the row can then record nothing over this.
      count("webhookDeliveries", dialect.affectedRows(await session.update(tables.webhookDeliveries).set({
        body: AUDIT_ERASED_TEXT,
        status: sql`CASE WHEN ${t.status!} = 'pending' THEN 'skipped' ELSE ${t.status!} END`,
        generation: sql`${t.generation!} + 1`,
      }).where(and(eq(t.tenantId!, request.tenantId), sql`${t.body!} <> ${AUDIT_ERASED_TEXT}`, or(...contains(t.body!, terms))))))
    }
    for (const [name, table, columns] of [["serviceAccounts", tables.serviceAccounts, ["owner", "createdBy"]], ["apiKeys", tables.apiKeys, ["createdBy", "revokedBy"]]] as const) {
      if (table === undefined || terms.length === 0) continue
      const t = table as Table
      const scopes = encodeExecutionScopeId({ kind: "tenant", tenantId: request.tenantId })
      for (const column of columns) {
        count(name, dialect.affectedRows(await session.update(table).set({ [column]: AUDIT_ERASED_TEXT }).where(and(eq(t.scopeId!, scopes), inArray(t[column]!, [...terms])))))
      }
    }
    if (tables.notifications !== undefined) {
      const t = tables.notifications as Table
      const match = [
        ...resources.map((resource) => and(eq(t.subjectType!, resource.type), eq(t.subjectId!, resource.id))!),
        ...(terms.length > 0 ? [inArray(t.recipientId!, [...terms]), inArray(t.dedupeKey!, [...terms]), ...contains(t.payload!, terms)] : []),
      ]
      if (match.length > 0) count("notifications", dialect.affectedRows(await session.delete(tables.notifications).where(and(eq(t.tenantId!, request.tenantId), or(...match)))))
    }
    if (tables.notificationPreferences !== undefined && terms.length > 0) {
      const t = tables.notificationPreferences as Table
      count("notificationPreferences", dialect.affectedRows(await session.delete(tables.notificationPreferences).where(and(eq(t.tenantId!, request.tenantId), inArray(t.recipientId!, [...terms])))))
    }
    if (tables.approvals !== undefined) await scrubApprovals(request.tenantId, resources, terms, count)
    if (tables.audit !== undefined) count("audit", await scrubAudit(request.tenantId, resources, terms))
  }

  /**
   * A sealed outbox row is re-sealed in its emptied form, so the relay still accepts it. A row whose seal was already wrong is
   * emptied and left with that seal, so it stays refused.
   */
  async function scrubSealedOutbox(table: object, match: SQL): Promise<number> {
    const t = table as Table
    const keyring = options.auditKeyring
    let changed = 0
    for (;;) {
      // A scrubbed row no longer matches, so the page is read again until nothing is left.
      const rows = await session.select().from(table).where(match).limit(PAGE)
      if (rows.length === 0) return changed
      if (keyring === undefined) throw new ConfigurationError("The outbox holds sealed rows of this subject, and erasing them needs the key that seals them. Fix: pass auditKeyring to the governance scrubber.")
      let progressed = 0
      for (const row of rows) {
        const facts = outboxRowFacts(table, row)
        const intact = await checkOutboxSeal(keyring, facts, { mac: String(row.seal), kid: String(row.sealKid) })
        if (intact === "unknown-key") throw new ConfigurationError(`A sealed outbox row is sealed with key ${String(row.sealKid)}, which the keyring does not hold. Fix: keep retired keys in the keyring while rows sealed with them exist.`)
        const erased = intact === "valid" ? await createOutboxSealer(keyring).sealFacts({ ...facts, payload: {} }, { erased: true, withoutProvenance: /^[ab]1:/.test(String(row.seal)) }) : undefined
        progressed += dialect.affectedRows(await session.update(table).set({ payload: emptied(t.payload!), ...(erased ? { seal: erased.mac, sealKid: erased.kid } : {}) }).where(and(eq(t.id!, row.id), eq(t.seal!, row.seal))))
      }
      if (progressed === 0) throw new PersistenceError("Sealed outbox rows could not be erased: they changed under the scrub. Fix: run the erasure again.")
      changed += progressed
    }
  }

  /**
   * A proposal is the subject's when it targets one of their resources, they proposed it, or its input holds a term (a sealed
   * input is searched by `scrubSealed`). An open one is closed as rejected, so it is never applied; the input, its digest and the
   * decision reasons are removed. The writes are conditional on the revision, so an apply running at the same time wins or loses whole.
   */
  async function scrubApprovals(tenantId: string, resources: FrameworkScrubRequest["resources"], terms: readonly string[], count: (name: string, changed: number) => void): Promise<void> {
    const t = tables.approvals as Table
    const d = tables.approvalDecisions as Table | undefined
    const match = [
      ...resources.map((resource) => and(eq(t.resourceType!, resource.type), eq(t.resourceId!, resource.id))!),
      ...(terms.length > 0 ? [inArray(t.proposerId!, [...terms]), ...contains(t.payload!, terms)] : []),
    ]
    if (match.length > 0) {
      for (;;) {
        // A scrubbed row no longer matches, so the page is read again until nothing is left.
        const rows = await session.select().from(tables.approvals).where(and(eq(t.tenantId!, tenantId), sql`${t.inputDigest!} <> ${AUDIT_ERASED_TEXT}`, or(...match))).limit(PAGE)
        let progressed = 0
        for (const row of rows) {
          const changed = await eraseProposal(tenantId, row, terms, count)
          progressed += changed
        }
        count("approvals", progressed)
        if (rows.length === 0 || progressed === 0) break
      }
    }
    if (d !== undefined && terms.length > 0) {
      // Decisions the subject took on other proposals: their identity and reason go, the decision stays counted. A rewritten
      // decision no longer matches, so the page is read again until a short one.
      for (;;) {
        const own = await session.select().from(tables.approvalDecisions).where(and(eq(d.tenantId!, tenantId), inArray(d.approverId!, [...terms]))).limit(PAGE)
        let progressed = 0
        for (const row of own) {
          progressed += dialect.affectedRows(await session.update(tables.approvalDecisions).set({ approverId: `${AUDIT_ERASED_TEXT}:${String(row.id)}`, approver: "{}", reason: null }).where(and(eq(d.tenantId!, tenantId), eq(d.id!, row.id))))
        }
        count("approvalDecisions", progressed)
        if (own.length < PAGE || progressed === 0) break
      }
    }
  }

  /** Removes one proposal's input and, when the subject proposed it, their identity; 0 when the row moved meanwhile. */
  async function eraseProposal(tenantId: string, row: Row, terms: readonly string[], count: (name: string, changed: number) => void): Promise<number> {
    const t = tables.approvals as Table
    const d = tables.approvalDecisions as Table | undefined
    const open = row.status === "pending" || row.status === "approved"
    const set: Row = {
      payload: "{}", inputDigest: AUDIT_ERASED_TEXT, revision: Number(row.revision) + 1,
      ...(open ? { status: "rejected", closedAtMs: Date.now() } : {}),
      ...(terms.includes(String(row.proposerId)) ? { proposerId: AUDIT_ERASED_TEXT, proposerAuthority: "{}" } : {}),
    }
    const changed = dialect.affectedRows(await session.update(tables.approvals).set(set).where(and(eq(t.tenantId!, tenantId), eq(t.id!, row.id), eq(t.revision!, row.revision))))
    if (changed > 0 && d !== undefined) count("approvalDecisions", dialect.affectedRows(await session.update(tables.approvalDecisions).set({ reason: null, inputDigest: AUDIT_ERASED_TEXT }).where(and(eq(d.tenantId!, tenantId), eq(d.approvalId!, row.id)))))
    return changed
  }

  /**
   * Sealed inputs, opened to be searched. Without the key they were sealed with, an open proposal could still be applied and
   * bring the subject's data back, so the scrub is refused while one exists.
   */
  async function scrubSealed(tenantId: string, terms: readonly string[], count: (name: string, changed: number) => void): Promise<void> {
    const t = tables.approvals as Table
    const encryption = options.fieldEncryption?.session()
    let after: string | undefined
    for (;;) {
      const rows = await session.select().from(tables.approvals).where(and(eq(t.tenantId!, tenantId), sql`${t.inputDigest!} <> ${AUDIT_ERASED_TEXT}`, sql`${t.payload!} LIKE ${`${DOCUMENT_ENVELOPE_PREFIX}%`}`, ...(after === undefined ? [] : [gt(t.id!, after)]))).orderBy(asc(t.id!)).limit(PAGE)
      for (const row of rows) {
        if (encryption === undefined) {
          if ((row.status === "pending" || row.status === "approved") && Number(row.expiresAtMs) > Date.now()) throw new ConfigurationError("Erasure found a sealed input of an open proposal and cannot search it. Fix: pass the approval service's fieldEncryption to the framework scrubber.")
          continue
        }
        const input = await encryption.openDocument({ kind: "approval", tenantId, id: String(row.id) }, String(row.payload))
        if (terms.some((term) => input.includes(JSON.stringify(term)))) count("approvals", await eraseProposal(tenantId, row, terms, count))
      }
      if (rows.length < PAGE) return
      after = String(rows[rows.length - 1]!.id)
    }
  }

  async function scrubAudit(tenantId: string, resources: FrameworkScrubRequest["resources"], terms: readonly string[]): Promise<number> {
    const t = tables.audit as Table
    const match = [
      ...resources.map((resource) => and(eq(t.resourceType!, resource.type), eq(t.resourceId!, resource.id))!),
      ...(terms.length > 0 ? [inArray(t.actorId!, [...terms]), ...[t.oldValue!, t.newValue!, t.metadata!].flatMap((column) => contains(column, terms))] : []),
    ]
    if (match.length === 0) return 0
    const ids = new Set(resources.map((resource) => resource.id))
    let changed = 0
    for (;;) {
      const rows = await session.select().from(tables.audit).where(and(eq(t.tenantId!, tenantId), or(...match))).limit(PAGE)
      let progressed = 0
      for (const row of rows) {
        const present = (field: string) => row[field] !== null && row[field] !== undefined && row[field] !== AUDIT_ERASED_TEXT
        const fields: AuditErasableField[] = (["oldValue", "newValue", "metadata"] as const).filter(present)
        if (present("reason")) fields.push("reason")
        if (present("resourceId") && (ids.has(String(row.resourceId)) || terms.includes(String(row.resourceId)))) fields.push("resourceId")
        if (present("actorId") && terms.includes(String(row.actorId))) fields.push("actorId")
        if (fields.length === 0) continue
        const set: Row = Object.fromEntries(fields.map((field) => [field, field === "oldValue" || field === "newValue" || field === "metadata" ? null : AUDIT_ERASED_TEXT]))
        if (row.seal !== null && row.seal !== undefined) {
          if (options.auditKeyring === undefined) throw new ConfigurationError("Erasing sealed audit records needs the audit keyring. Fix: pass auditKeyring to the framework scrubber.")
          const before = row.erased ? (JSON.parse(String(row.erased)) as { fields: AuditErasableField[] }).fields : []
          const erased = [...new Set([...before, ...fields])]
          const digests = JSON.parse(typeof row.fieldDigests === "string" ? row.fieldDigests : JSON.stringify(row.fieldDigests)) as Record<string, { d: string; s?: string }>
          for (const field of erased) delete digests[field]?.s
          set.fieldDigests = JSON.stringify(digests)
          set.erased = await sealAuditErasure(options.auditKeyring, { id: String(row.id), fields: erased, at: Date.now() })
        }
        progressed += dialect.affectedRows(await session.update(tables.audit).set(set).where(and(eq(t.tenantId!, tenantId), eq(t.id!, row.id))))
      }
      changed += progressed
      if (rows.length < PAGE || progressed === 0) return changed
    }
  }

  return Object.freeze({
    async scrub(request: FrameworkScrubRequest) {
      const counts: Record<string, number> = {}
      const size = Math.max(Math.ceil(request.resources.length / CHUNK), Math.ceil(request.terms.length / CHUNK))
      const resources = chunks(request.resources, CHUNK)
      const terms = chunks(request.terms, CHUNK)
      for (let index = 0; index < size; index += 1) await scrubChunk(request, resources[index] ?? [], terms[index] ?? [], counts)
      // Once for all terms: every sealed input has to be opened.
      if (tables.approvals !== undefined && request.terms.length > 0) await scrubSealed(request.tenantId, request.terms, (name, changed) => { if (changed > 0) counts[name] = (counts[name] ?? 0) + changed })
      return counts
    },
  })
}
