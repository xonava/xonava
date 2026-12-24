// @ts-nocheck
// A config module for the real-process `migrate` and `doctor` tests. Its schema migrator runs on a real SQLite database file
// (XONAVA_FIXTURE_DB, through node:sqlite behind a D1-shaped binding); its audit sink appends one JSON line per audit record to
// XONAVA_FIXTURE_AUDIT, so a test can read what the process audited.
import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { defineOperationsConfig } from "@xonava/core/admin"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { createOperationContext } from "@xonava/core/operation"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { createD1SchemaMigrator } from "@xonava/adapters/migrate"

const sqlite = new DatabaseSync(process.env.XONAVA_FIXTURE_DB)
sqlite.exec("PRAGMA foreign_keys = ON")
const returnsRows = (query) => /^\s*(select|with|pragma)\b/i.test(query)
const statement = (sql, params = []) => ({
  sql, params,
  bind: (...values) => statement(sql, values),
  run: async () => { sqlite.prepare(sql).run(...params); return { success: true } },
  all: async () => ({ results: returnsRows(sql) ? sqlite.prepare(sql).all(...params) : [] }),
})
const database = {
  prepare: (sql) => statement(sql),
  batch: async (statements) => {
    sqlite.exec("BEGIN")
    try { for (const each of statements) sqlite.prepare(each.sql).run(...each.params); sqlite.exec("COMMIT") } catch (error) { sqlite.exec("ROLLBACK"); throw error }
    return statements.map(() => ({ success: true }))
  },
}

const capabilities = {
  interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false,
  persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000,
}
const persistence = { dialect: "test", capabilities, repository: () => { throw new Error("unused") }, runInTransaction: async (work) => work(persistence) }
const environment = createOperationContext({
  persistence, runtimeCapabilities: { deferredExecution: false, cache: false },
  clock: { now: () => new Date("2030-01-01T00:00:00.000Z") }, idGenerator: () => randomUUID(),
  ...(process.env.XONAVA_FIXTURE_NO_AUDIT === "1" ? {} : { auditSinkFactory: { create: () => ({ write: async (record) => { sqlite.prepare("INSERT INTO audit_records (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES (?, ?, ?, ?, ?, ?, ?)").run(record.id, 1, record.action, record.resourceType, record.resourceId, record.actor.id, record.actor.kind); appendFileSync(process.env.XONAVA_FIXTURE_AUDIT, `${JSON.stringify({ action: record.action, resourceType: record.resourceType, newValue: record.newValue })}\n`) } }) } }),
})

const issuedAt = "2029-12-31T00:00:00.000Z"
const scope = { kind: "platform", platformKey: "default" }
const operator = async (request) => {
  const actor = { id: "operator-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: issuedAt } }
  const identity = { actor, subject: actor }
  const scopeId = encodeExecutionScopeId(scope)
  return {
    requestId: request.requestId, correlationId: request.correlationId, identity, scope, scopeId,
    authority: { identity, correlationId: request.correlationId, grant: {
      grantId: "grant-1", source: { kind: "route", routeKey: request.route.routeKey }, target: { scope, scopeId }, purpose: "operations", reason: "operator cli", issuedAt,
      policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: issuedAt, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" },
    } },
    route: request.route, signal: request.signal, deadline: request.deadline,
  }
}

export default defineOperationsConfig({
  environment, operator,
  authorize: ({ action, operation }) => (process.env.XONAVA_FIXTURE_DENY === "1"
    ? { allowed: false, reason: "denied by the fixture" }
    : action.action === "schema.apply" ? { allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request.identity, scope: operation.request.scope, writableFields: new Set() }) } : { allowed: true }),
  schema: createD1SchemaMigrator({ database, owner: "cli-fixture" }),
})

export const project = { features: {} }
export function close() { sqlite.close() }
