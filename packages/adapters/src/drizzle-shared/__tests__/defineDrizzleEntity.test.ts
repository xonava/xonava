import { describe, expect, it } from "vitest"
import { z } from "zod"
import { getTableColumns } from "drizzle-orm"
import * as pg from "drizzle-orm/pg-core"
import * as mysql from "drizzle-orm/mysql-core"
import * as sqlite from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { defineDrizzleEntity as definePg, DrizzleEntityRegistry as PgRegistry } from "../../drizzle-pg/index"
import { defineDrizzleEntity as defineMySql, DrizzleMySqlEntityRegistry } from "../../drizzle-mysql/index"
import { defineDrizzleEntity as defineD1, DrizzleEntityRegistry as D1Registry } from "../../drizzle-d1/index"

/** Read-only options: no create/update/delete route, so neither validation nor a version field is required. */
const READ_ONLY = {
  moduleKey: "test.rows",
  entityScope: { kind: "platform", acknowledged: true },
  policy: { skipCapabilityCheck: true },
  routes: { create: false, update: false, delete: false },
  validation: {},
} as const

/** The read-only options without validation, so the default schemas are derived. */
const { validation: _validation, ...DERIVED } = READ_ONLY
const policy = { skipCapabilityCheck: true } as const

function configurationError(run: () => unknown): ConfigurationError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError)
    return error as ConfigurationError
  }
  throw new Error("expected a ConfigurationError")
}

const status = pg.pgEnum("dde_status", ["open", "closed"])

describe("defineDrizzleEntity: field types", () => {
  it("maps every supported PostgreSQL column type, nullable unless NOT NULL", () => {
    const table = pg.pgTable("pg_types", {
      pk: pg.text("pk").primaryKey(),
      text: pg.text("text"), varchar: pg.varchar("varchar"), char: pg.char("char"), pgEnum: status("pg_enum"), textEnum: pg.text("text_enum", { enum: ["x", "y"] }),
      uuid: pg.uuid("uuid"),
      integer: pg.integer("integer"), smallint: pg.smallint("smallint"), serial: pg.serial("serial"), smallserial: pg.smallserial("smallserial"),
      bigint: pg.bigint("bigint", { mode: "number" }), bigserial: pg.bigserial("bigserial", { mode: "number" }),
      real: pg.real("real"), double: pg.doublePrecision("double"), numericNumber: pg.numeric("numeric_number", { mode: "number" }),
      boolean: pg.boolean("boolean"), timestamp: pg.timestamp("timestamp"), date: pg.date("date", { mode: "date" }), dateString: pg.date("date_string"),
      json: pg.json("json"), jsonb: pg.jsonb("jsonb"), array: pg.text("array").array(),
      numeric: pg.numeric("numeric", { precision: 10, scale: 2 }), numericNoScale: pg.numeric("numeric_no_scale", { precision: 7 }),
      required: pg.text("required").notNull(),
    })
    const n = { nullable: true }
    expect(definePg(table, { ...READ_ONLY, entity: { name: "pgTypes" } }).definition.entity.fields).toStrictEqual({
      pk: { type: "string" },
      text: { type: "string", ...n }, varchar: { type: "string", ...n }, char: { type: "string", ...n },
      pgEnum: { type: "enum", enumValues: ["open", "closed"], ...n }, textEnum: { type: "enum", enumValues: ["x", "y"], ...n },
      uuid: { type: "uuid", ...n },
      integer: { type: "number", ...n }, smallint: { type: "number", ...n }, serial: { type: "number" }, smallserial: { type: "number" },
      bigint: { type: "number", ...n }, bigserial: { type: "number" },
      real: { type: "number", ...n }, double: { type: "number", ...n }, numericNumber: { type: "number", ...n },
      boolean: { type: "boolean", ...n }, timestamp: { type: "datetime", ...n }, date: { type: "date", ...n }, dateString: { type: "date", ...n },
      json: { type: "json", ...n }, jsonb: { type: "json", ...n }, array: { type: "json", ...n },
      numeric: { type: "decimal", precision: 10, scale: 2, ...n }, numericNoScale: { type: "decimal", precision: 7, scale: 0, ...n },
      required: { type: "string" },
    })
  })

  it("maps every supported MySQL column type", () => {
    const table = mysql.mysqlTable("mysql_types", {
      pk: mysql.varchar("pk", { length: 36 }).primaryKey(),
      text: mysql.text("text"), varchar: mysql.varchar("varchar", { length: 10 }), char: mysql.char("char"), mysqlEnum: mysql.mysqlEnum("mysql_enum", ["a", "b"]),
      int: mysql.int("int"), tinyint: mysql.tinyint("tinyint"), smallint: mysql.smallint("smallint"), mediumint: mysql.mediumint("mediumint"),
      bigint: mysql.bigint("bigint", { mode: "number" }), serial: mysql.serial("serial"),
      float: mysql.float("float"), double: mysql.double("double"), real: mysql.real("real"), decimalNumber: mysql.decimal("decimal_number", { mode: "number" }),
      boolean: mysql.boolean("boolean"), timestamp: mysql.timestamp("timestamp"), datetime: mysql.datetime("datetime"),
      date: mysql.date("date"), dateString: mysql.date("date_string", { mode: "string" }), json: mysql.json("json"),
      decimal: mysql.decimal("decimal", { precision: 8, scale: 3 }),
    })
    const n = { nullable: true }
    expect(defineMySql(table, { ...READ_ONLY, entity: { name: "mysqlTypes" } }).definition.entity.fields).toStrictEqual({
      pk: { type: "string" },
      text: { type: "string", ...n }, varchar: { type: "string", ...n }, char: { type: "string", ...n }, mysqlEnum: { type: "enum", enumValues: ["a", "b"], ...n },
      int: { type: "number", ...n }, tinyint: { type: "number", ...n }, smallint: { type: "number", ...n }, mediumint: { type: "number", ...n },
      // Drizzle reports MySQL serial columns as nullable unless they are the primary key.
      bigint: { type: "number", ...n }, serial: { type: "number", ...n },
      float: { type: "number", ...n }, double: { type: "number", ...n }, real: { type: "number", ...n }, decimalNumber: { type: "number", ...n },
      boolean: { type: "boolean", ...n }, timestamp: { type: "datetime", ...n }, datetime: { type: "datetime", ...n },
      date: { type: "date", ...n }, dateString: { type: "date", ...n }, json: { type: "json", ...n },
      decimal: { type: "decimal", precision: 8, scale: 3, ...n },
    })
  })

  it("maps every supported SQLite (D1) column type", () => {
    const table = sqlite.sqliteTable("sqlite_types", {
      pk: sqlite.text("pk").primaryKey(),
      text: sqlite.text("text"), textEnum: sqlite.text("text_enum", { enum: ["on", "off"] }), integer: sqlite.integer("integer"), real: sqlite.real("real"),
      numericNumber: sqlite.numeric("numeric_number", { mode: "number" }), boolean: sqlite.integer("boolean", { mode: "boolean" }),
      timestamp: sqlite.integer("timestamp", { mode: "timestamp" }), timestampMs: sqlite.integer("timestamp_ms", { mode: "timestamp_ms" }),
      textJson: sqlite.text("text_json", { mode: "json" }), blobJson: sqlite.blob("blob_json", { mode: "json" }),
    })
    const n = { nullable: true }
    expect(defineD1(table, { ...READ_ONLY, entity: { name: "sqliteTypes" } }).definition.entity.fields).toStrictEqual({
      pk: { type: "string" },
      text: { type: "string", ...n }, textEnum: { type: "enum", enumValues: ["on", "off"], ...n }, integer: { type: "number", ...n }, real: { type: "number", ...n },
      numericNumber: { type: "number", ...n }, boolean: { type: "boolean", ...n },
      timestamp: { type: "datetime", ...n }, timestampMs: { type: "datetime", ...n },
      textJson: { type: "json", ...n }, blobJson: { type: "json", ...n },
    })
  })

  it("copies enum values instead of sharing the column's array", () => {
    const table = pg.pgTable("enum_copy", { id: pg.text("id").primaryKey(), state: status("state") })
    const { definition } = definePg(table, { ...READ_ONLY, entity: { name: "enumCopy" } })
    expect(definition.entity.fields.state.enumValues).not.toBe(table.state.enumValues)
    expect(Object.isFrozen(table.state.enumValues)).toBe(false)
  })

  it("rejects a column type without a framework field type, naming the column, table and type", () => {
    const table = pg.pgTable("big_rows", { id: pg.text("id").primaryKey(), counter: pg.bigint("counter", { mode: "bigint" }) })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entity: { name: "bigRows" } })).message)
      .toBe('Column "counter" of table "big_rows" has Drizzle column type "PgBigInt64", which maps to no field type. Fix: declare the field in entity.fields.')
  })

  it("uses an entity.fields override as given, in place of the derived descriptor", () => {
    const table = pg.pgTable("overrides", { id: pg.text("id").primaryKey(), counter: pg.bigint("counter", { mode: "bigint" }), label: pg.text("label") })
    const { definition } = definePg(table, { ...READ_ONLY, entity: { name: "overrides", fields: { id: { type: "uuid" }, counter: { type: "string", nullable: true } } } })
    expect(definition.entity.fields).toStrictEqual({ id: { type: "uuid" }, counter: { type: "string", nullable: true }, label: { type: "string", nullable: true } })
  })

  it("rejects an override for a field that is not a column", () => {
    const table = pg.pgTable("overrides_unknown", { id: pg.text("id").primaryKey() })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entity: { name: "overridesUnknown", fields: { missing: { type: "string" } } as never } })).message)
      .toBe('Entity "overridesUnknown" declares field "missing", which is not a column of table "overrides_unknown". Fix: declare only fields that are columns of the table, or remove the override.')
  })

  it("leaves a decimal column without precision to defineEntity's own check", () => {
    const table = pg.pgTable("decimals", { id: pg.text("id").primaryKey(), amount: pg.numeric("amount") })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entity: { name: "decimals" } })).message)
      .toBe('Entity "decimals" decimal field "amount" has an invalid precision or scale. Fix: declare precision of at least 1 and a scale between 0 and the precision.')
  })
})

describe("defineDrizzleEntity: primary key, tenant and version fields", () => {
  it("reads the primary key from the column marked primary", () => {
    const table = pg.pgTable("keyed", { code: pg.text("code").primaryKey(), id: pg.text("id").notNull() })
    expect(definePg(table, { ...READ_ONLY, entity: { name: "keyed" } }).definition.primaryKey).toBe("code")
  })

  it("lets entity.primaryKey override the primary column", () => {
    const table = pg.pgTable("keyed_override", { code: pg.text("code").primaryKey(), slug: pg.text("slug").notNull() })
    expect(definePg(table, { ...READ_ONLY, entity: { name: "keyedOverride", primaryKey: "slug" } }).definition.entity.primaryKey).toBe("slug")
  })

  it("rejects a table without a primary column unless entity.primaryKey is set", () => {
    const table = pg.pgTable("unkeyed", { slug: pg.text("slug").notNull() })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entity: { name: "unkeyed" } })).message)
      .toBe('Table "unkeyed" has 0 primary key columns, so the entity has no single id. Fix: mark exactly one column with .primaryKey() or set entity.primaryKey.')
    expect(definePg(table, { ...READ_ONLY, entity: { name: "unkeyed", primaryKey: "slug" } }).definition.primaryKey).toBe("slug")
  })

  it("rejects a table with several primary columns unless entity.primaryKey is set", () => {
    const table = pg.pgTable("double_keyed", { a: pg.text("a").primaryKey(), b: pg.text("b").primaryKey() })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entity: { name: "doubleKeyed" } })).message)
      .toBe('Table "double_keyed" has 2 primary key columns, so the entity has no single id. Fix: mark exactly one column with .primaryKey() or set entity.primaryKey.')
    expect(definePg(table, { ...READ_ONLY, entity: { name: "doubleKeyed", primaryKey: "b" } }).definition.primaryKey).toBe("b")
  })

  it("leaves an entity.primaryKey that is not a column to defineEntity's own check", () => {
    const table = pg.pgTable("bad_key", { id: pg.text("id").primaryKey() })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entity: { name: "badKey", primaryKey: "nope" as never } })).message)
      .toBe('Entity "badKey" references unknown primary key "nope", which is not a declared field. Fix: use a field name from entity.fields.')
  })

  const tenantTable = pg.pgTable("tenant_rows", { id: pg.text("id").primaryKey(), tenantId: pg.text("tenant_id").notNull(), ownerId: pg.text("owner_id").notNull() })

  it("uses tenantId as the tenant field of a tenant-scoped entity", () => {
    const { definition } = definePg(tenantTable, { ...READ_ONLY, entityScope: { kind: "tenant" }, entity: { name: "tenantRows" } })
    expect(definition.entity.tenantField).toBe("tenantId")
    expect(definition.tenantField).toBe("tenantId")
  })

  it("lets entity.tenantField override the convention", () => {
    const { definition } = definePg(tenantTable, { ...READ_ONLY, entityScope: { kind: "tenant" }, entity: { name: "tenantRows", tenantField: "ownerId" } })
    expect(definition.entity.tenantField).toBe("ownerId")
  })

  it("declares no tenant field for an entity that is not tenant-scoped, even with a tenantId column", () => {
    const { definition } = definePg(tenantTable, { ...READ_ONLY, entity: { name: "tenantRows" } })
    expect(Object.hasOwn(definition.entity, "tenantField")).toBe(false)
  })

  it("leaves a tenant-scoped table without tenantId to defineEntity's own check", () => {
    const table = pg.pgTable("no_tenant", { id: pg.text("id").primaryKey() })
    expect(configurationError(() => definePg(table, { ...READ_ONLY, entityScope: { kind: "tenant" }, entity: { name: "noTenant" } })).message)
      .toBe('Entity "noTenant" requests tenant scoping but declares no tenantField, so rows could not be tied to a tenant. Fix: set entity.tenantField to the tenant column, or use another entityScope.')
  })

  it("leaves an explicit tenant field on an entity that is not tenant-scoped to defineEntity's own check", () => {
    expect(configurationError(() => definePg(tenantTable, { ...READ_ONLY, entity: { name: "tenantRows", tenantField: "tenantId" } })).message)
      .toBe('Entity "tenantRows" declares tenantField "tenantId" but entityScope is not tenant, so the field would never be enforced. Fix: remove tenantField, or set entityScope to tenant.')
  })

  const versioned = pg.pgTable("versioned", { id: pg.text("id").primaryKey(), version: pg.integer("version").notNull(), rev: pg.integer("rev").notNull() })

  it("uses version as the version field", () => {
    const { definition } = definePg(versioned, { ...READ_ONLY, entity: { name: "versioned" } })
    expect(definition.entity.versionField).toBe("version")
    expect(definition.versionField).toBe("version")
  })

  it("lets entity.versionField override the convention", () => {
    expect(definePg(versioned, { ...READ_ONLY, entity: { name: "versioned", versionField: "rev" } }).definition.entity.versionField).toBe("rev")
  })

  it("declares no version field with versionField: false", () => {
    const { definition } = definePg(versioned, { ...READ_ONLY, entity: { name: "versioned", versionField: false } })
    expect(Object.hasOwn(definition.entity, "versionField")).toBe(false)
    expect(definition.versionField).toBeUndefined()
  })

  it("declares no version field when the table has no version column", () => {
    const table = pg.pgTable("unversioned", { id: pg.text("id").primaryKey() })
    expect(Object.hasOwn(definePg(table, { ...READ_ONLY, entity: { name: "unversioned" } }).definition.entity, "versionField")).toBe(false)
  })

  it("defers to optimisticConcurrency.versionField instead of applying the convention", () => {
    const { definition } = definePg(versioned, { ...READ_ONLY, optimisticConcurrency: { versionField: "rev" }, entity: { name: "versioned" } })
    expect(definition.entity.versionField).toBe("rev")
  })

  it("leaves conflicting version fields to defineEntity's own check", () => {
    expect(configurationError(() => definePg(versioned, { ...READ_ONLY, optimisticConcurrency: { versionField: "rev" }, entity: { name: "versioned", versionField: "version" } })).message)
      .toBe('Entity "versioned" names two different version fields in entity.versionField and optimisticConcurrency.versionField. Fix: declare the version field once, or make both name the same field.')
  })

  it("passes descriptor options other than fields and keys through to the entity", () => {
    const table = pg.pgTable("described", { id: pg.text("id").primaryKey(), code: pg.text("code").notNull(), deletedAt: pg.timestamp("deleted_at") })
    const { definition } = definePg(table, { ...READ_ONLY, entity: { name: "described", namespace: "ns", immutableFields: ["code"], deleteStrategy: "hard", deletedAtField: "deletedAt" } })
    expect(definition.entity).toStrictEqual({
      name: "described", namespace: "ns", immutableFields: ["code"], deleteStrategy: "hard", deletedAtField: "deletedAt", primaryKey: "id",
      fields: { id: { type: "string" }, code: { type: "string" }, deletedAt: { type: "datetime", nullable: true } },
    })
  })
})

describe("defineDrizzleEntity: result and registration", () => {
  const table = pg.pgTable("projects", { id: pg.text("id").primaryKey(), tenantId: pg.text("tenant_id").notNull(), name: pg.text("name").notNull(), version: pg.integer("version").notNull() })
  const validation = { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) }
  const options = {
    moduleKey: "tenant.projects",
    entityScope: { kind: "tenant" as const },
    policy: { customCapabilityKey: "projects" },
    validation,
    cache: { tag: "projects" },
    audit: { includeValues: false },
    routes: { delete: false },
    searchableColumns: ["name"],
    filterableColumns: ["name"],
    sortableColumns: ["name"],
    listDefaults: { sortColumn: "name" },
    queryLimits: { maxOffset: 100 },
    crud: { create: { transformInput: async ({ input }: { input: { name: string } }) => input } },
  }

  it("returns exactly what defineEntity returns for the hand-written input, with every other option passed through", () => {
    const derived = definePg(table, { ...options, entity: { name: "project" } })
    const handWritten = defineEntity({
      ...options,
      entity: { name: "project", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    })
    expect(derived.definition).toStrictEqual(handWritten)
    expect(derived.definition.validation.createBody).toBe(validation.createBody)
  })

  it("returns the table and a frozen map of every column", () => {
    const derived = definePg(table, { ...options, entity: { name: "project" } })
    expect(derived.table).toBe(table)
    expect(derived.columnMap).toStrictEqual({ ...getTableColumns(table) })
    expect(derived.columnMap.tenantId).toBe(table.tenantId)
    expect(Object.isFrozen(derived.columnMap)).toBe(true)
    expect(Object.isFrozen(derived)).toBe(true)
    expect(Object.isFrozen(getTableColumns(table))).toBe(false)
  })

  it("registers into the PostgreSQL registry under the entity name and namespace", () => {
    const registry = new PgRegistry()
    const derived = definePg(table, { ...options, registry, entity: { name: "project" } })
    expect(registry.get("project")).toEqual({ table, columnMap: derived.columnMap, entity: expect.objectContaining({ name: "project" }) })
    const namespaced = new PgRegistry()
    definePg(table, { ...options, registry: namespaced, entity: { name: "project", namespace: "archive" } })
    expect(namespaced.get("project")).toBeUndefined()
    expect(namespaced.get("project", "archive")?.columnMap).toStrictEqual({ ...getTableColumns(table) })
  })

  it("registers into the MySQL and D1 registries", () => {
    const mysqlTable = mysql.mysqlTable("projects", { id: mysql.varchar("id", { length: 36 }).primaryKey(), name: mysql.text("name").notNull() })
    const mysqlRegistry = new DrizzleMySqlEntityRegistry()
    defineMySql(mysqlTable, { ...READ_ONLY, registry: mysqlRegistry, entity: { name: "project" } })
    expect(mysqlRegistry.get("project")?.table).toBe(mysqlTable)
    const d1Table = sqlite.sqliteTable("projects", { id: sqlite.text("id").primaryKey(), name: sqlite.text("name").notNull() })
    const d1Registry = new D1Registry()
    const { definition } = defineD1(d1Table, { ...READ_ONLY, registry: d1Registry, entity: { name: "project" } })
    expect(d1Registry.get("project")).toStrictEqual({ table: d1Table, columnMap: { ...getTableColumns(d1Table) }, entity: definition.entity })
  })

  it("surfaces the registry's own rejection of a duplicate registration", () => {
    const registry = new PgRegistry()
    definePg(table, { ...options, registry, entity: { name: "project" } })
    expect(configurationError(() => definePg(table, { ...options, cache: false, registry, entity: { name: "project" } })).message)
      .toBe('Entity "project" is already registered in the Drizzle entity registry, so a second registration would replace its mapping. Fix: register each entity key once.')
  })
})

describe("defineDrizzleEntity: default validation", () => {
  const writable = pg.pgTable("writable", {
    id: pg.text("id").primaryKey(),
    tenantId: pg.text("tenant_id").notNull(),
    version: pg.integer("version").notNull(),
    name: pg.text("name").notNull(),
    note: pg.text("note"),
    priority: pg.integer("priority").notNull().default(0),
    score: pg.doublePrecision("score").notNull(),
    ref: pg.uuid("ref").notNull(),
    active: pg.boolean("active").notNull(),
    state: status("state").notNull(),
    meta: pg.jsonb("meta"),
  })
  const tenantOptions = { moduleKey: "test.rows", entityScope: { kind: "tenant" }, policy } as const
  const schemas = () => {
    const { validation } = definePg(writable, { ...tenantOptions, entity: { name: "writable" } }).definition
    return { create: validation.createBody as unknown as z.ZodObject, update: validation.updateBody as unknown as z.ZodObject }
  }
  const valid = { name: "n", score: 1.5, ref: "00000000-0000-4000-8000-000000000000", active: true, state: "open" }

  it("covers the writable columns only: not the primary key, tenant or version field", () => {
    expect(Object.keys(schemas().create.shape)).toEqual(["name", "note", "priority", "score", "ref", "active", "state", "meta"])
  })

  it("requires NOT NULL columns without a default, and accepts null only for nullable columns", () => {
    const { create } = schemas()
    expect(create.parse(valid)).toEqual(valid)
    expect(create.parse({ ...valid, note: null, meta: null, priority: 3 })).toEqual({ ...valid, note: null, meta: null, priority: 3 })
    expect(create.safeParse({ ...valid, meta: { tags: ["a"] } }).success).toBe(true)
    for (const key of ["name", "score", "ref", "active", "state"]) {
      const { [key]: _omitted, ...rest } = valid as Record<string, unknown>
      expect(create.safeParse(rest).success, key).toBe(false)
    }
    expect(create.safeParse({ ...valid, priority: null }).success).toBe(false)
    expect(create.safeParse({ ...valid, name: null }).success).toBe(false)
  })

  it("checks each value against its field type", () => {
    const { create } = schemas()
    for (const patch of [{ name: 1 }, { score: "1" }, { ref: "not-a-uuid" }, { active: "true" }, { state: "pending" }, { priority: 1.5 }, { meta: () => 1 }]) {
      expect(create.safeParse({ ...valid, ...patch }).success, JSON.stringify(Object.keys(patch))).toBe(false)
    }
  })

  it("is strict: unknown and managed keys are refused", () => {
    const { create, update } = schemas()
    for (const extra of [{ other: 1 }, { id: "x" }, { tenantId: "t" }, { version: 2 }]) {
      expect(create.safeParse({ ...valid, ...extra }).success).toBe(false)
      expect(update.safeParse(extra).success).toBe(false)
    }
  })

  it("makes every update field optional", () => {
    const { update } = schemas()
    expect(update.parse({})).toEqual({})
    expect(update.parse({ name: "renamed" })).toEqual({ name: "renamed" })
    expect(update.safeParse({ name: 1 }).success).toBe(false)
  })

  it("rejects fractions for integer columns of every dialect and accepts them for floating-point columns", () => {
    const body = (result: { definition: { validation: object } }) => (result.definition.validation as { createBody: z.ZodObject }).createBody
    const pgBody = (value: pg.PgColumnBuilderBase) => body(definePg(pg.pgTable("numbers", { id: pg.text("id").primaryKey(), value }), { ...DERIVED, entity: { name: "numbers" } }))
    const mysqlBody = (value: mysql.MySqlColumnBuilderBase) => body(defineMySql(mysql.mysqlTable("numbers", { id: mysql.varchar("id", { length: 36 }).primaryKey(), value }), { ...DERIVED, entity: { name: "numbers" } }))
    const sqliteBody = (value: sqlite.SQLiteColumnBuilderBase) => body(defineD1(sqlite.sqliteTable("numbers", { id: sqlite.text("id").primaryKey(), value }), { ...DERIVED, entity: { name: "numbers" } }))
    const cases: Array<[string, z.ZodObject, boolean]> = [
      ["pg integer", pgBody(pg.integer("value").notNull()), false],
      ["pg smallint", pgBody(pg.smallint("value").notNull()), false],
      ["pg serial", pgBody(pg.serial("value")), false],
      ["pg smallserial", pgBody(pg.smallserial("value")), false],
      ["pg bigint", pgBody(pg.bigint("value", { mode: "number" }).notNull()), false],
      ["pg bigserial", pgBody(pg.bigserial("value", { mode: "number" })), false],
      ["pg real", pgBody(pg.real("value").notNull()), true],
      ["pg double", pgBody(pg.doublePrecision("value").notNull()), true],
      ["pg numeric number", pgBody(pg.numeric("value", { mode: "number" }).notNull()), true],
      ["mysql int", mysqlBody(mysql.int("value").notNull()), false],
      ["mysql tinyint", mysqlBody(mysql.tinyint("value").notNull()), false],
      ["mysql smallint", mysqlBody(mysql.smallint("value").notNull()), false],
      ["mysql mediumint", mysqlBody(mysql.mediumint("value").notNull()), false],
      ["mysql bigint", mysqlBody(mysql.bigint("value", { mode: "number" }).notNull()), false],
      ["mysql serial", mysqlBody(mysql.serial("value")), false],
      ["mysql float", mysqlBody(mysql.float("value").notNull()), true],
      ["mysql double", mysqlBody(mysql.double("value").notNull()), true],
      ["mysql real", mysqlBody(mysql.real("value").notNull()), true],
      ["mysql decimal number", mysqlBody(mysql.decimal("value", { mode: "number" }).notNull()), true],
      ["sqlite integer", sqliteBody(sqlite.integer("value").notNull()), false],
      ["sqlite real", sqliteBody(sqlite.real("value").notNull()), true],
      ["sqlite numeric number", sqliteBody(sqlite.numeric("value", { mode: "number" }).notNull()), true],
    ]
    for (const [label, create, acceptsFraction] of cases) {
      expect(create.safeParse({ value: 1.5 }).success, label).toBe(acceptsFraction)
      expect(create.safeParse({ value: 2 }).success, label).toBe(true)
    }
  })

  it("uses an integer schema for a field overridden to integer", () => {
    const table = pg.pgTable("overridden", { id: pg.text("id").primaryKey(), value: pg.doublePrecision("value").notNull() })
    const create = definePg(table, { ...DERIVED, entity: { name: "overridden", fields: { value: { type: "integer" } } } }).definition.validation.createBody as z.ZodObject
    expect(create.safeParse({ value: 1.5 }).success).toBe(false)
    expect(create.safeParse({ value: 1 }).success).toBe(true)
  })

  it("follows a field overridden away from number on an integer column", () => {
    const table = pg.pgTable("relabelled", { id: pg.text("id").primaryKey(), value: pg.integer("value").notNull() })
    const create = definePg(table, { ...DERIVED, entity: { name: "relabelled", fields: { value: { type: "string" } } } }).definition.validation.createBody as z.ZodObject
    expect(create.safeParse({ value: "abc" }).success).toBe(true)
    expect(create.safeParse({ value: 1 }).success).toBe(false)
  })

  it("leaves out generated columns, identity columns and timestamps with a default", () => {
    const table = pg.pgTable("managed", {
      id: pg.text("id").primaryKey(),
      name: pg.text("name").notNull(),
      seq: pg.integer("seq").generatedAlwaysAsIdentity(),
      upper: pg.text("upper").generatedAlwaysAs("x"),
      createdAt: pg.timestamp("created_at").notNull().defaultNow(),
      updatedAt: pg.timestamp("updated_at").$onUpdate(() => new Date()),
      day: pg.date("day", { mode: "date" }).default(new Date(0)),
      label: pg.text("label").notNull().default("x"),
    })
    const create = definePg(table, { ...DERIVED, entity: { name: "managed" } }).definition.validation.createBody as z.ZodObject
    expect(Object.keys(create.shape)).toEqual(["name", "label"])
    expect(create.parse({ name: "n" })).toEqual({ name: "n" })
  })

  it("leaves out immutable, soft-delete, application-scope and optimistic-concurrency fields", () => {
    const table = pg.pgTable("protected", {
      id: pg.text("id").primaryKey(), appKey: pg.text("app_key").notNull(), code: pg.text("code").notNull(), deletedAt: pg.timestamp("deleted_at"),
      removedAt: pg.timestamp("removed_at"), rev: pg.integer("rev").notNull(), version: pg.integer("version").notNull(), name: pg.text("name").notNull(),
    })
    const { definition } = definePg(table, {
      moduleKey: "test.rows", policy, entityScope: { kind: "application", field: "appKey" },
      lifecycle: { kind: "soft-delete", deletedAtField: "deletedAt" },
      optimisticConcurrency: { versionField: "rev" },
      entity: { name: "protected", immutableFields: ["code"], deletedAtField: "removedAt", versionField: false },
    })
    expect(Object.keys((definition.validation.createBody as unknown as z.ZodObject).shape)).toEqual(["version", "name"])
    expect(definition.entity.versionField).toBe("rev")
  })

  it("rejects a writable field without a default schema, naming the field and its type", () => {
    const table = pg.pgTable("dated", { id: pg.text("id").primaryKey(), dueAt: pg.timestamp("due_at").notNull() })
    expect(configurationError(() => definePg(table, { ...DERIVED, entity: { name: "dated" } })).message)
      .toBe('Entity "dated" has no default validation schema for field "dueAt" of type "datetime", so its input cannot be validated. Fix: pass validation for the entity.')
  })

  it("does not derive schemas when validation is given", () => {
    const table = pg.pgTable("dated", { id: pg.text("id").primaryKey(), dueAt: pg.timestamp("due_at").notNull() })
    expect(definePg(table, { ...READ_ONLY, validation: {}, entity: { name: "dated" } }).definition.validation).toStrictEqual({})
  })
})

describe("defineDrizzleEntity: durable codec fields", () => {
  const cents = {
    key: "cents",
    encode: (value: unknown) => String(value).padStart(8, "0"),
    decode: (value: unknown) => BigInt(String(value)),
    preserves: { equality: true, order: true },
    encodedSchema: { type: "string", pattern: "^\\d{8}$" },
  }
  const durableCodecs = { cents } as never
  const fields = { price: { type: "custom", durableCodec: "cents", nullable: true } } as const
  const options = { moduleKey: "test.ledger", entityScope: { kind: "tenant" as const }, policy, filterableColumns: ["price"], sortableColumns: ["price"], durableCodecs }
  const handWritten = (extra: Record<string, unknown> = {}) => defineEntity({
    ...options,
    ...extra,
    entity: { name: "ledger", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, price: { type: "custom", durableCodec: "cents", nullable: true } } },
  } as never)

  const pgTable = pg.pgTable("ledger_pg", { id: pg.text("id").primaryKey(), tenantId: pg.text("tenant_id").notNull(), version: pg.integer("version").notNull(), price: pg.text("price") })
  const mysqlTable = mysql.mysqlTable("ledger_my", { id: mysql.varchar("id", { length: 36 }).primaryKey(), tenantId: mysql.varchar("tenant_id", { length: 36 }).notNull(), version: mysql.int("version").notNull(), price: mysql.varchar("price", { length: 16 }) })
  const sqliteTable = sqlite.sqliteTable("ledger_d1", { id: sqlite.text("id").primaryKey(), tenantId: sqlite.text("tenant_id").notNull(), version: sqlite.integer("version").notNull(), price: sqlite.text("price") })
  const derive = (dialect: "pg" | "mysql" | "d1") => {
    const input = { ...options, entity: { name: "ledger", fields } } as never
    return dialect === "pg" ? definePg(pgTable, input).definition : dialect === "mysql" ? defineMySql(mysqlTable, input).definition : defineD1(sqliteTable, input).definition
  }

  it.each(["pg", "mysql", "d1"] as const)("declares the same entity as the hand-written definition on %s, codec registry included", (dialect) => {
    const derived = derive(dialect)
    const { validation: _derivedValidation, ...derivedRest } = derived as unknown as Record<string, unknown>
    const { validation: _handValidation, ...handRest } = handWritten({ validation: derived.validation }) as unknown as Record<string, unknown>
    expect(derivedRest).toStrictEqual(handRest)
    expect(derived.entity.durableCodecs).toStrictEqual({ cents })
    expect(Object.isFrozen(derived.entity.durableCodecs)).toBe(true)
    expect(derived.entity.fields.price).toStrictEqual({ type: "custom", durableCodec: "cents", nullable: true })
  })

  it.each(["pg", "mysql", "d1"] as const)("validates a codec column on %s as the canonical encoded form only", (dialect) => {
    const create = derive(dialect).validation.createBody as unknown as z.ZodObject
    expect(create.safeParse({ price: "00000100" }).success).toBe(true)
    expect(create.safeParse({ price: null }).success).toBe(true)
    expect(create.safeParse({ price: "100" }).success).toBe(false)
    expect(create.safeParse({ price: 100 }).success).toBe(false)
    expect(create.safeParse({ price: "00000100", extra: 1 }).success).toBe(false)
  })

  it("refuses a custom field whose codec is not registered, and a codec on a field that is not custom", () => {
    expect(() => definePg(pgTable, { ...options, durableCodecs: {} as never, entity: { name: "ledger", fields } } as never)).toThrow(ConfigurationError)
    expect(() => definePg(pgTable, { ...options, entity: { name: "ledger", fields: { price: { type: "string", durableCodec: "cents" } } } } as never)).toThrow(ConfigurationError)
  })

  it("refuses filtering or sorting on a codec that preserves neither equality nor order", () => {
    const opaque = { ...cents, preserves: undefined } as never
    expect(() => definePg(pgTable, { ...options, durableCodecs: { cents: opaque }, entity: { name: "ledger", fields } } as never)).toThrow(ConfigurationError)
  })
})
