import { describe, expect, it } from "vitest"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import type { SQL } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { auditCommand, cacheGenerationCommand, checkCommand, deleteCommand, idempotencyCommitCommand, insertCommand, outboxCommand, updateCommand, type AtomicBatchCommand, type AtomicBatchItemResult } from "@xonava/core/persistence"
import { toD1SemanticItems, toD1SemanticResults } from "../d1SemanticBatch"
import type { DrizzleD1Adapter } from "../d1Session"

const table = sqliteTable("rows", { id: text("id").primaryKey(), status: text("status"), version: integer("version").notNull() })
const columnMap = { id: table.id, status: table.status, version: table.version }
const ref = { name: "rows", primaryKey: "id", versionField: "version", fields: ["id", "status", "version"] }
const mapping = { table, columnMap, entity: { name: "rows", primaryKey: "id", versionField: "version" } }
const actor = { id: "u", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as never

/** Records the statements a command builds; each is a tagged object the way a Drizzle query is opaque to the provider. */
function fakeAdapter() {
  const built: { kind: string; table: unknown; values?: Record<string, unknown>; where?: SQL<unknown> }[] = []
  const adapter = {
    raw: {
      insert: (target: unknown) => ({ values: (values: Record<string, unknown>) => { const statement = { kind: "insert", table: target, values }; built.push(statement); return statement } }),
      update: (target: unknown) => ({ set: (values: Record<string, unknown>) => ({ where: (where: SQL<unknown>) => { const statement = { kind: "update", table: target, values, where }; built.push(statement); return statement } }) }),
      delete: (target: unknown) => ({ where: (where: SQL<unknown>) => { const statement = { kind: "delete", table: target, where }; built.push(statement); return statement } }),
    },
  } as unknown as DrizzleD1Adapter
  return { adapter, built }
}

const guard = () => ({ guard: true }) as never

const items = (commands: readonly AtomicBatchCommand[], hasGuard = true, resolver = (name: string) => (name === "rows" ? mapping : undefined)) => {
  const { adapter, built } = fakeAdapter()
  return { items: toD1SemanticItems(commands, adapter, (entity) => resolver(entity.name) as never, hasGuard ? guard : undefined), built }
}

describe("toD1SemanticItems", () => {
  it("maps the non-row kinds onto the items the batch executor already runs", () => {
    const record = auditCommand({ id: "a1", occurredAt: new Date(0), action: "x", resourceType: "rows", resourceId: "1", tenantId: null, actor, oldValue: null, newValue: null })
    const event = outboxCommand({ id: "o1", type: "t", version: 1, aggregateType: "rows", aggregateId: "1", idempotencyKey: "k", payload: {} } as never)
    const receipt = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t" })
    const { items: mapped } = items([record, event, receipt, cacheGenerationCommand("tag")], false)
    expect(mapped).toEqual([{ kind: "audit", record: record.record }, { kind: "outbox", record: event.record }, { kind: "idempotency", commit: receipt.commit }, { kind: "cache-generation", tag: "tag" }])
  })

  it("plans an insert as one unguarded statement, defaulting the version", () => {
    const { items: mapped, built } = items([insertCommand({ entity: ref, values: { id: "a", status: "open" } })], false)
    expect(mapped).toEqual([{ kind: "command", command: { kind: "statement", statement: built[0] } }])
    expect("expectedAffectedRows" in (mapped[0] as { command: object }).command).toBe(false)
    expect(built[0]).toMatchObject({ kind: "insert", table, values: { id: "a", status: "open", version: 1 } })
  })

  it("expects exactly one affected row from every update and delete, so the guard can roll the batch back", () => {
    const { items: mapped, built } = items([updateCommand({ entity: ref, id: "a", expectedVersion: 2, values: { status: "x" } }), deleteCommand({ entity: ref, id: "b" })])
    expect(mapped).toEqual([
      { kind: "command", command: { kind: "statement", statement: built[0], expectedAffectedRows: 1 } },
      { kind: "command", command: { kind: "statement", statement: built[1], expectedAffectedRows: 1 } },
    ])
    expect(built.map((statement) => statement.kind)).toEqual(["update", "delete"])
    const dialect = new SQLiteSyncDialect()
    expect(dialect.sqlToQuery(built[0]!.where!).params).toEqual(["a", 2])
    expect(dialect.sqlToQuery(built[1]!.where!).params).toEqual(["b"])
    expect(Object.keys(built[0]!.values!)).toEqual(["status", "version"])
  })

  it("refuses an update or delete without the guard table before building anything for it, but not an insert", () => {
    const insert = insertCommand({ entity: ref, values: { id: "a" } })
    for (const command of [updateCommand({ entity: ref, id: "a", values: { status: "x" } }), deleteCommand({ entity: ref, id: "a" })]) {
      expect(() => items([insert, command], false)).toThrow(ConfigurationError)
      expect(() => items([insert, command], false)).toThrow(/require mutationAssertionTable for update, delete and check commands/)
    }
    expect(() => items([insert], false)).not.toThrow()
  })

  it("refuses an unregistered entity and a reference that disagrees with the registration", () => {
    expect(() => items([insertCommand({ entity: { name: "ghost", fields: ["id"] }, values: { id: "a" } })])).toThrow(/Entity "ghost" is not registered/)
    expect(() => items([insertCommand({ entity: { ...ref, versionField: undefined } as never, values: { id: "a" } })])).toThrow(/version field/)
  })
})

describe("toD1SemanticResults", () => {
  const kinds = (results: readonly { kind: string; result: unknown }[]) => results.map((entry) => entry.kind)
  const stored: AtomicBatchItemResult[] = [{ kind: "command", result: { meta: { changes: 1 } } }, { kind: "command", result: { meta: { changes: 1 } } }, { kind: "command", result: {} }, { kind: "audit", result: {} }, { kind: "outbox", result: {} }, { kind: "idempotency", result: {} }, { kind: "cache-generation", result: {} }]
  const commands: AtomicBatchCommand[] = [
    insertCommand({ entity: ref, values: { id: "a" } }), updateCommand({ entity: ref, id: "a", values: { status: "x" } }), deleteCommand({ entity: ref, id: "a" }),
    auditCommand({ id: "a1", occurredAt: new Date(0), action: "x", resourceType: "rows", resourceId: "1", tenantId: null, actor, oldValue: null, newValue: null }),
    outboxCommand({ id: "o1", type: "t", version: 1, aggregateType: "rows", aggregateId: "1", idempotencyKey: "k", payload: {} } as never),
    idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t" }), cacheGenerationCommand("tag"),
  ]

  it("reports one positional result per command in the semantic vocabulary", () => {
    const results = toD1SemanticResults(commands, stored)
    expect(kinds(results)).toEqual(["insert", "update", "delete", "audit", "outbox", "idempotencyCommit", "cacheGeneration"])
    expect(results.slice(0, 3).map((entry) => entry.result)).toEqual([{ affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 }])
    expect(results.slice(3).map((entry) => entry.result)).toEqual([{ applied: true }, { applied: true }, { applied: true }, { applied: true }])
  })

  it("reports an idempotent replay as not applied", () => {
    const replayed = stored.map((entry): AtomicBatchItemResult => ({ ...entry, result: { replayed: true } }))
    const results = toD1SemanticResults(commands, replayed)
    expect(results.slice(0, 3).map((entry) => entry.result)).toEqual([{ affectedRows: 0, replayed: true }, { affectedRows: 0, replayed: true }, { affectedRows: 0, replayed: true }])
    expect(results.slice(3).map((entry) => entry.result)).toEqual([{ applied: false, replayed: true }, { applied: false, replayed: true }, { applied: false, replayed: true }, { applied: false, replayed: true }])
  })

  it("is not fooled by a result that merely mentions replayed", () => {
    const odd: AtomicBatchItemResult[] = [{ kind: "command", result: { replayed: false } }, { kind: "command", result: null }]
    expect(toD1SemanticResults(commands.slice(0, 2), odd).map((entry) => entry.result)).toEqual([{ affectedRows: 1 }, { affectedRows: 1 }])
  })

  it("refuses a result list of the wrong length", () => {
    expect(() => toD1SemanticResults(commands, stored.slice(1))).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("D1 returned 6 results for 7 semantic commands") }))
    expect(() => toD1SemanticResults(commands.slice(0, 1), stored)).toThrow(/7 results for 1 semantic commands/)
  })
})

describe("toD1SemanticItems: check", () => {
  const entity = { name: "rows", primaryKey: "id", versionField: "version", fields: ["id", "status", "version"] }

  it("is one guard statement that counts the matching rows, marked as an assertion", () => {
    const { adapter } = fakeAdapter()
    const counted: unknown[] = []
    const [item] = toD1SemanticItems([checkCommand({ entity, id: "a" })], adapter, () => mapping as never, (actual) => { counted.push(actual); return "guard" as never })
    expect(item).toEqual({ kind: "command", command: { kind: "statement", statement: "guard", isAssertion: true } })
    expect(counted).toHaveLength(1)
  })

  it("is refused without the guard table, and returns zero affected rows", () => {
    expect(() => items([checkCommand({ entity, id: "a" })], false)).toThrow(/mutationAssertionTable/)
    expect(toD1SemanticResults([checkCommand({ entity, id: "a" })], [{ kind: "command", result: {} }])).toEqual([{ kind: "check", result: { affectedRows: 0 } }])
    expect(toD1SemanticResults([checkCommand({ entity, id: "a" })], [{ kind: "command", result: { replayed: true } }])).toEqual([{ kind: "check", result: { affectedRows: 0, replayed: true } }])
  })
})
