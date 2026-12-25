/**
 * Every place the adapters delete a row. A new delete statement fails this test until it is listed here as guarded by legal
 * holds (and given a scenario in testing/integration/shared/governance.ts) or exempt with the reason.
 */
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import * as core from "@xonava/core/execution"

const SRC = fileURLToPath(new URL("../", import.meta.url))
const GUARD = /\b(?:notHeld|tenantNotHeld|auditNotHeld|governedDelete|holds\.tables|holdGuard\?\.allowed)\b|\bholds: \{ tables|dialect\.unheld|heldBy\(|scopeNotHeld|D1_HOLD_TABLES/

/** `[delete statements, how holds apply]`. */
const PATHS: Readonly<Record<string, readonly [number, string]>> = {
  "drizzle-pg/drizzleAuditRetention.ts": [1, "guarded"],
  "drizzle-pg/drizzleIdempotencyStore.ts": [2, "guarded: prune. Exempt: release of the caller's own in-progress reservation, which holds no result"],
  "drizzle-pg/drizzleJobProgressStore.ts": [1, "guarded"],
  "drizzle-pg/drizzleJobStore.ts": [3, "guarded"],
  "drizzle-pg/drizzleRepository.ts": [2, "guarded"],
  "drizzle-pg/drizzleQuotaStore.ts": [1, "guarded"],
  "drizzle-pg/drizzleSequenceStore.ts": [1, "guarded"],
  "drizzle-pg/drizzleTemporalHistoryStore.ts": [2, "guarded"],
  "drizzle-pg/drizzleWorkflowStore.ts": [3, "guarded"],
  "drizzle-pg/pgAtomicRecordBackend.ts": [1, "guarded"],
  "drizzle-pg/pgSemanticBatch.ts": [1, "guarded"],
  "drizzle-pg/pgSession.ts": [1, "exempt: the session wrapper the guarded statements run through"],
  "drizzle-mysql/drizzleAuditRetention.ts": [1, "guarded"],
  "drizzle-mysql/drizzleIdempotencyStore.ts": [2, "guarded: prune. Exempt: release of the caller's own in-progress reservation"],
  "drizzle-mysql/drizzleJobProgressStore.ts": [1, "guarded"],
  "drizzle-mysql/drizzleJobStore.ts": [3, "guarded"],
  "drizzle-mysql/drizzleRepository.ts": [2, "guarded"],
  "drizzle-mysql/drizzleQuotaStore.ts": [1, "guarded"],
  "drizzle-mysql/drizzleSequenceStore.ts": [1, "guarded"],
  "drizzle-mysql/drizzleTemporalHistoryStore.ts": [1, "guarded"],
  "drizzle-mysql/drizzleWorkflowStore.ts": [3, "guarded"],
  "drizzle-mysql/mysqlAtomicBackends.ts": [1, "guarded"],
  "drizzle-mysql/mysqlSemanticBatch.ts": [1, "guarded"],
  "drizzle-d1/d1AssertionRetention.ts": [1, "exempt: guard rows hold no business data"],
  "drizzle-d1/d1AtomicRecordBackend.ts": [1, "guarded"],
  "drizzle-d1/d1SemanticBatch.ts": [1, "guarded"],
  "drizzle-d1/d1Session.ts": [1, "exempt: the session wrapper the guarded statements run through"],
  "drizzle-d1/drizzleAuditRetention.ts": [1, "guarded"],
  "drizzle-d1/drizzleIdempotencyStore.ts": [2, "guarded: prune. Exempt: release of the caller's own in-progress reservation"],
  "drizzle-d1/drizzleJobProgressStore.ts": [1, "guarded"],
  "drizzle-d1/drizzleJobStore.ts": [3, "guarded"],
  "drizzle-d1/drizzlePersistenceProvider.ts": [2, "guarded"],
  "drizzle-d1/drizzleRepository.ts": [2, "guarded"],
  "drizzle-d1/drizzleQuotaStore.ts": [1, "guarded"],
  "drizzle-d1/drizzleSequenceStore.ts": [1, "guarded"],
  "drizzle-d1/drizzleTemporalHistoryStore.ts": [1, "guarded"],
  "drizzle-d1/drizzleWorkflowStore.ts": [3, "guarded"],
  "drizzle-shared/auditChainStore.ts": [1, "guarded"],
  "drizzle-shared/auditInline.ts": [2, "exempt: drops a transaction's in-memory queue of records to link; no row is deleted"],
  "drizzle-shared/webhookStore.ts": [4, "guarded: every delete carries the tenant hold condition"],
  "drizzle-shared/notificationStore.ts": [1, "guarded: every delete carries the tenant hold condition"],
  "drizzle-shared/governanceStores.ts": [3, "exempt: the erasure scrub, which createSubjectErasure runs inside LegalHoldStore.shield after checking every row it names"],
  "drizzle-shared/outboxTableRetention.ts": [1, "guarded"],
}

function deletes(source: string): number {
  const code = source.split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join("\n")
  return (code.match(/DELETE +FROM|DELETE [a-z]+ +FROM|\.delete\(/g) ?? []).length
}

describe("every delete path is accounted for by legal holds", () => {
  const files = readdirSync(SRC, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith("drizzle"))
    .flatMap((entry) => readdirSync(`${SRC}${entry.name}`).filter((name) => name.endsWith(".ts")).map((name) => `${entry.name}/${name}`))

  it("lists each file that deletes, with its number of delete statements", () => {
    const found = Object.fromEntries(files.map((file) => [file, deletes(readFileSync(`${SRC}${file}`, "utf8"))] as const).filter(([, count]) => count > 0))
    expect(found).toEqual(Object.fromEntries(Object.entries(PATHS).map(([file, [count]]) => [file, count])))
  })

  it("puts the hold guard into every file marked guarded", () => {
    for (const [file, [, how]] of Object.entries(PATHS)) if (how.startsWith("guarded")) expect(GUARD.test(readFileSync(`${SRC}${file}`, "utf8")), file).toBe(true)
  })

  it("guards the approval prune, which deletes through the repositories", () => {
    expect(readFileSync(`${SRC}drizzle-shared/holdGuard.ts`, "utf8")).toContain("entity.namespace === APPROVAL_NAMESPACE")
  })

  it("knows every retention prune the framework offers", () => {
    expect(Object.keys(core).filter((name) => name.endsWith("RetentionPrune")).sort()).toEqual([
      "assertionRetentionPrune", "auditRetentionPrune", "idempotencyRetentionPrune", "inboxRetentionPrune", "jobProgressRetentionPrune", "jobRetentionPrune",
      "outboxRetentionPrune", "outboxTableRetentionPrune", "sequenceRetentionPrune", "temporalRetentionPrune", "workflowInstanceRetentionPrune", "workflowSignalRetentionPrune",
    ])
  })
})
