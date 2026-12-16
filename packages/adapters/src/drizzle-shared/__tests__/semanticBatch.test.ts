import { describe, expect, it, vi } from "vitest"
import { PgDialect, integer, pgTable, text } from "drizzle-orm/pg-core"
import { MySqlDialect } from "drizzle-orm/mysql-core"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import type { SQL } from "drizzle-orm"
import { ConfigurationError, ConflictError, Predicate, ValidationError } from "@xonava/core/domain"
import { auditCommand, cacheGenerationCommand, deleteCommand, idempotencyCommitCommand, insertCommand, outboxCommand, updateCommand, type AtomicBatchCommand } from "@xonava/core/persistence"
import {
  applySemanticCommands, checkedSemanticMapping, planSemanticWrite, validateSemanticCommands,
  type PlannedSemanticWrite, type SemanticBatchDialect, type SemanticEntityMapping,
} from "../semanticBatch"

const table = pgTable("rows", { id: text("id").primaryKey(), tenantId: text("tenant_id"), status: text("status"), version: integer("version").notNull() })
const columnMap = { id: table.id, tenantId: table.tenantId, status: table.status, version: table.version }
const mapping: SemanticEntityMapping<typeof table> = { table, columnMap, entity: { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId" } }
const ref = { name: "rows", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "status", "version"] }
const plainRef = { name: "rows", primaryKey: "id", fields: ["id", "status"] }
const plainMapping: SemanticEntityMapping<typeof table> = { table, columnMap, entity: { name: "rows" } }

const dialect = new PgDialect()
const sqlOf = (value: SQL<unknown>) => { const { sql, params } = dialect.sqlToQuery(value); return { sql, params } }
const write = <K extends PlannedSemanticWrite<typeof table>["kind"]>(plan: PlannedSemanticWrite<typeof table>, kind: K) => {
  expect(plan.kind).toBe(kind)
  return plan as Extract<PlannedSemanticWrite<typeof table>, { kind: K }>
}

describe("planSemanticWrite", () => {
  describe("insert", () => {
    it("passes the values through unchanged and defaults a versioned entity's version to 1", () => {
      const plan = write(planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", status: "open" } }), mapping, "postgres"), "insert")
      expect(plan.table).toBe(table)
      expect(plan.values).toEqual({ id: "a", status: "open", version: 1 })
    })

    it("keeps a supplied valid version and refuses an invalid one", () => {
      expect(write(planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", version: 7 } }), mapping, "postgres"), "insert").values).toEqual({ id: "a", version: 7 })
      expect(() => planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", version: -1 } }), mapping, "postgres")).toThrow()
      expect(() => planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", version: 1.5 } }), mapping, "postgres")).toThrow()
    })

    it("adds no version to an unversioned entity", () => {
      expect(write(planSemanticWrite(insertCommand({ entity: plainRef, values: { id: "a" } }), plainMapping, "postgres"), "insert").values).toEqual({ id: "a" })
    })

    it("does not alias the command's frozen values", () => {
      const command = insertCommand({ entity: plainRef, values: { id: "a" } })
      const plan = write(planSemanticWrite(command, plainMapping, "postgres"), "insert")
      expect(plan.values).not.toBe(command.values)
      expect(Object.isFrozen(plan.values)).toBe(false)
    })
  })

  describe("update", () => {
    it("selects by id and version, bounds the version, and increments it", () => {
      const plan = write(planSemanticWrite(updateCommand({ entity: ref, id: "a", expectedVersion: 3, values: { status: "x" } }), mapping, "postgres"), "update")
      const where = sqlOf(plan.where)
      expect(where.sql).toBe('("rows"."id" = $1 and "rows"."version" = $2 and "rows"."version" < 9007199254740991)')
      expect(where.params).toEqual(["a", 3])
      expect(Object.keys(plan.values)).toEqual(["status", "version"])
      expect(plan.values.status).toBe("x")
      expect(sqlOf(plan.values.version as SQL<unknown>).sql).toBe('"rows"."version" + 1')
    })

    it("increments without fencing when no expected version is given", () => {
      const plan = write(planSemanticWrite(updateCommand({ entity: ref, id: "a", values: { status: "x" } }), mapping, "postgres"), "update")
      expect(sqlOf(plan.where)).toEqual({ sql: '("rows"."id" = $1 and "rows"."version" < 9007199254740991)', params: ["a"] })
      expect(sqlOf(plan.values.version as SQL<unknown>).sql).toBe('"rows"."version" + 1')
    })

    it("refuses an expected version that cannot be incremented", () => {
      const command = { ...updateCommand({ entity: ref, id: "a", expectedVersion: 1, values: { status: "x" } }), expectedVersion: Number.MAX_SAFE_INTEGER }
      expect(() => planSemanticWrite(command as never, mapping, "postgres")).toThrow()
    })

    it("compiles the condition with the repositories' predicate compiler, after the id and version", () => {
      const plan = write(planSemanticWrite(updateCommand({ entity: ref, id: "a", expectedVersion: 1, condition: Predicate.eq("tenantId", "t1"), values: { status: "x" } }), mapping, "postgres"), "update")
      const where = sqlOf(plan.where)
      expect(where.sql).toContain('"rows"."id" = $1 and "rows"."version" = $2 and "rows"."version" < 9007199254740991 and (')
      expect(where.sql).toContain('"rows"."tenant_id"')
      expect(where.params).toContain("t1")
      expect(where.params.slice(0, 2)).toEqual(["a", 1])
    })

    it("uses the dialect's own predicate semantics", () => {
      const condition = Predicate.startsWith("status", "op")
      const render = (predicates: "postgres" | "mysql" | "sqlite") => {
        const plan = write(planSemanticWrite(updateCommand({ entity: plainRef, id: "a", condition, values: { status: "x" } }), plainMapping, predicates), "update")
        return plan.where
      }
      expect(sqlOf(render("postgres")).sql).not.toBe(new MySqlDialect().sqlToQuery(render("mysql")).sql)
      expect(new SQLiteSyncDialect().sqlToQuery(render("sqlite")).sql).toBeTypeOf("string")
    })

    it("an unversioned entity is selected by id alone and gets no version change", () => {
      const plan = write(planSemanticWrite(updateCommand({ entity: plainRef, id: 5, values: { status: "x" } }), plainMapping, "postgres"), "update")
      expect(sqlOf(plan.where)).toEqual({ sql: '"rows"."id" = $1', params: [5] })
      expect(plan.values).toEqual({ status: "x" })
    })

    it("does not alias the command's frozen values", () => {
      const command = updateCommand({ entity: plainRef, id: "a", values: { status: "x" } })
      const plan = write(planSemanticWrite(command, plainMapping, "postgres"), "update")
      expect(plan.values).not.toBe(command.values)
    })
  })

  describe("delete", () => {
    it("selects by id and expected version without the increment bound", () => {
      const plan = write(planSemanticWrite(deleteCommand({ entity: ref, id: "a", expectedVersion: 3 }), mapping, "postgres"), "delete")
      expect(sqlOf(plan.where)).toEqual({ sql: '("rows"."id" = $1 and "rows"."version" = $2)', params: ["a", 3] })
    })

    it("deletes a versioned entity by id alone when no version is expected, and adds the condition", () => {
      expect(sqlOf(write(planSemanticWrite(deleteCommand({ entity: ref, id: "a" }), mapping, "postgres"), "delete").where)).toEqual({ sql: '"rows"."id" = $1', params: ["a"] })
      const withCondition = sqlOf(write(planSemanticWrite(deleteCommand({ entity: ref, id: "a", expectedVersion: 1, condition: Predicate.eq("status", "open") }), mapping, "postgres"), "delete").where)
      expect(withCondition.sql).toContain('"rows"."id" = $1 and "rows"."version" = $2 and (')
      expect(withCondition.params).toEqual(["a", 1, "open"])
    })

    it("an unversioned entity's delete ignores no version", () => {
      expect(sqlOf(write(planSemanticWrite(deleteCommand({ entity: plainRef, id: "a" }), plainMapping, "postgres"), "delete").where)).toEqual({ sql: '"rows"."id" = $1', params: ["a"] })
    })
  })
})

describe("planSemanticWrite: unmapped fields", () => {
  const unmapped = { name: "rows", primaryKey: "id", fields: ["id", "derived", "toString"] }
  it("refuses a written field the column map does not hold, including an inherited property name", () => {
    for (const field of ["derived", "toString"]) {
      expect(() => planSemanticWrite(insertCommand({ entity: unmapped, values: { id: "a", [field]: 1 } }), plainMapping, "postgres")).toThrow(`writes field "${field}", which is not mapped to a column`)
      expect(() => planSemanticWrite(updateCommand({ entity: unmapped, id: "a", values: { [field]: 1 } }), plainMapping, "postgres")).toThrow(ConfigurationError)
    }
  })
  it("a delete writes no field", () => {
    expect(() => planSemanticWrite(deleteCommand({ entity: unmapped, id: "a" }), plainMapping, "postgres")).not.toThrow()
  })
})

describe("checkedSemanticMapping", () => {
  const check = (entity: Parameters<typeof insertCommand>[0]["entity"], over: { primaryKey?: string; versionField?: string | undefined; tenantField?: string | undefined } = {}, columns = columnMap) =>
    checkedSemanticMapping(insertCommand({ entity, values: { id: "a" } }).entity, { table, columnMap: columns, entity: { ...mapping.entity, ...over } as never })

  it("returns the mapping when the reference agrees", () => {
    expect(check(ref)).toEqual(expect.objectContaining({ table }))
  })

  it("refuses a missing registration, naming the entity and its namespace", () => {
    expect(() => checkedSemanticMapping(insertCommand({ entity: { ...ref, namespace: "crm" }, values: { id: "a" } }).entity, undefined)).toThrow(new ConfigurationError('Entity "crm:rows" is not registered in the Drizzle entity registry, so the command has no table mapping. Fix: register the entity with the persistence provider registry before use.'))
    expect(() => checkedSemanticMapping(insertCommand({ entity: ref, values: { id: "a" } }).entity, undefined)).toThrow('Entity "rows" is not registered')
  })

  it("refuses a reference that disagrees about the primary key, the version field or the tenant field", () => {
    expect(() => check(ref, { primaryKey: "other" })).toThrow(/primary key "id" but the registered entity uses "other"/)
    expect(() => check(ref, { versionField: undefined })).toThrow(/disagrees with the registered entity about its version field/)
    expect(() => check(plainRef, { versionField: "version" })).toThrow(/version field/)
    expect(() => check(ref, { tenantField: undefined })).toThrow(/tenant field/)
    expect(() => check({ ...ref, tenantField: undefined } as never, {})).toThrow(/tenant field/)
  })

  it("defaults the registered primary key to id", () => {
    expect(checkedSemanticMapping(insertCommand({ entity: plainRef, values: { id: "a" } }).entity, plainMapping)).toBe(plainMapping)
  })

  it("does not require every listed field to be a column", () => {
    expect(check({ ...ref, fields: [...ref.fields, "derived"] }, {}, { id: table.id, tenantId: table.tenantId, status: table.status, version: table.version })).toBeDefined()
  })
})

describe("applySemanticCommands", () => {
  const actor = { id: "u", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as never
  const audit = auditCommand({ id: "a1", occurredAt: new Date(0), action: "x", resourceType: "rows", resourceId: "1", tenantId: null, actor, oldValue: null, newValue: null })
  const outbox = outboxCommand({ id: "o1", type: "t", version: 1, aggregateType: "rows", aggregateId: "1", idempotencyKey: "k", payload: {} } as never)
  const receipt = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t" })

  function fake(affected: (plan: PlannedSemanticWrite<typeof table>) => number = () => 1) {
    const calls: string[] = []
    const dialectLike: SemanticBatchDialect<typeof table> = {
      predicates: "postgres",
      resolve: vi.fn((entity) => { calls.push(`resolve:${entity.name}`); return mapping }),
      write: vi.fn(async (plan) => { calls.push(`write:${plan.kind}`); return affected(plan) }),
      audit: vi.fn(async (record) => { calls.push(`audit:${record.id}`) }),
      outbox: vi.fn(async (record) => { calls.push(`outbox:${record.id}`) }),
      idempotencyCommit: vi.fn(async (commit) => { calls.push(`receipt:${commit.key}`) }),
      cacheGeneration: vi.fn(async (tag) => { calls.push(`cache:${tag}`) }),
    }
    return { dialectLike, calls }
  }

  it("applies every command kind in order and reports one positional result each", async () => {
    const { dialectLike, calls } = fake()
    const results = await applySemanticCommands([
      insertCommand({ entity: ref, values: { id: "n" } }), updateCommand({ entity: ref, id: "a", values: { status: "x" } }), deleteCommand({ entity: ref, id: "b" }),
      audit, outbox, receipt, cacheGenerationCommand("tag"),
    ], dialectLike, "postgresql")
    expect(calls).toEqual(["resolve:rows", "write:insert", "resolve:rows", "write:update", "resolve:rows", "write:delete", "audit:a1", "outbox:o1", "receipt:k", "cache:tag"])
    expect(results).toEqual([
      { kind: "insert", result: { affectedRows: 1 } }, { kind: "update", result: { affectedRows: 1 } }, { kind: "delete", result: { affectedRows: 1 } },
      { kind: "audit", result: { applied: true } }, { kind: "outbox", result: { applied: true } }, { kind: "idempotencyCommit", result: { applied: true } }, { kind: "cacheGeneration", result: { applied: true } },
    ])
    expect(dialectLike.audit).toHaveBeenCalledWith(audit.record)
    expect(dialectLike.outbox).toHaveBeenCalledWith(outbox.record)
    expect(dialectLike.idempotencyCommit).toHaveBeenCalledWith(receipt.commit)
  })

  it("hands the planned write to the dialect with the dialect's predicate flavour", async () => {
    const { dialectLike } = fake()
    await applySemanticCommands([updateCommand({ entity: ref, id: "a", expectedVersion: 1, values: { status: "x" } })], dialectLike, "postgresql")
    const plan = vi.mocked(dialectLike.write).mock.calls[0]![0]
    expect(plan.kind).toBe("update")
    expect(plan.table).toBe(table)
  })

  it("fails a conditional write that matched no row, or more than one, naming only the kind and entity", async () => {
    for (const affected of [0, 2]) {
      for (const command of [updateCommand({ entity: ref, id: "a", values: { status: "x" } }), deleteCommand({ entity: ref, id: "a" })]) {
        const { dialectLike } = fake(() => affected)
        const error = await applySemanticCommands([command], dialectLike, "d1").catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(ConflictError)
        expect((error as ConflictError).message).toBe(`The ${command.kind} of rows matched no row; the batch was rolled back.`)
        expect((error as ConflictError).details).toEqual({ dialect: "d1", reason: "semantic-batch-miss", command: command.kind, entity: "rows" })
      }
    }
  })

  it("does not apply the row-count check to an insert", async () => {
    const { dialectLike } = fake(() => 0)
    await expect(applySemanticCommands([insertCommand({ entity: ref, values: { id: "n" } })], dialectLike, "d1")).resolves.toEqual([{ kind: "insert", result: { affectedRows: 0 } }])
  })

  it("stops at the first failure and runs nothing after it", async () => {
    const { dialectLike, calls } = fake((plan) => (plan.kind === "update" ? 0 : 1))
    await expect(applySemanticCommands([insertCommand({ entity: ref, values: { id: "n" } }), updateCommand({ entity: ref, id: "a", values: { status: "x" } }), audit, cacheGenerationCommand("tag")], dialectLike, "postgresql")).rejects.toBeInstanceOf(ConflictError)
    expect(calls).toEqual(["resolve:rows", "write:insert", "resolve:rows", "write:update"])
  })

  it("propagates a dialect failure unchanged", async () => {
    const { dialectLike } = fake()
    const failure = new Error("boom")
    vi.mocked(dialectLike.audit).mockRejectedValueOnce(failure)
    await expect(applySemanticCommands([audit], dialectLike, "postgresql")).rejects.toBe(failure)
  })

  it("refuses a hand-built or mutated command before anything is written", async () => {
    const { dialectLike, calls } = fake()
    const forged = { ...updateCommand({ entity: ref, id: "a", values: { status: "x" } }), values: { nope: 1 } } as unknown as AtomicBatchCommand
    await expect(applySemanticCommands([insertCommand({ entity: ref, values: { id: "n" } }), forged], dialectLike, "postgresql")).rejects.toBeInstanceOf(ValidationError)
    expect(calls).toEqual([])
  })

  it("refuses an entity the dialect cannot resolve", async () => {
    const { dialectLike } = fake()
    vi.mocked(dialectLike.resolve).mockReturnValueOnce(undefined)
    await expect(applySemanticCommands([insertCommand({ entity: ref, values: { id: "n" } })], dialectLike, "postgresql")).rejects.toBeInstanceOf(ConfigurationError)
    expect(dialectLike.write).not.toHaveBeenCalled()
  })
})

describe("validateSemanticCommands", () => {
  it("returns a frozen, detached, validated list", () => {
    const command = insertCommand({ entity: ref, values: { id: "n" } })
    const list = validateSemanticCommands([command])
    expect(list).toEqual([command])
    expect(Object.isFrozen(list)).toBe(true)
    expect(list[0]).not.toBe(command)
  })

  it("refuses a forged command", () => {
    expect(() => validateSemanticCommands([{ version: 1, kind: "truncate" } as never])).toThrow(ValidationError)
  })
})
