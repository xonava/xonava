import { createHash, createHmac } from "node:crypto"
import { PgDialect, boolean, date, doublePrecision, integer, pgEnum, pgSchema, pgTable, text, timestamp, uuid, varchar, char, numeric } from "drizzle-orm/pg-core"
import type { SQL } from "drizzle-orm"
import { describe, expect, it, vi } from "vitest"
import { createAbacBundle, defineAbacModule, type AbacContext, type AbacPolicy, type AbacModuleCatalog, type VerifiedAbacPolicyBundle } from "@xonava/core/domain"
import type { OperationsConfig } from "@xonava/core/admin"
import { definePgRowSecurity, pgRowSecurityProject, createDrizzlePersistenceProvider, type PgRowSecurityOptions, type PgRowSecurityQuery, type PgRowSecurityTable } from ".."
import { rowSecurityContext, signingKeyPads } from "../rowSecurity/context"
import { policyFingerprint, tableNames } from "../rowSecurity/definition"
import { quoteLiteral, statementHash } from "../rowSecurity/generate"
import { createDrizzlePersistenceProvider as createD1 } from "../../drizzle-d1"
import { createDrizzleMySqlPersistenceProvider } from "../../drizzle-mysql"
import { normalizeDrizzleError } from "../../drizzle-shared/errors"
import { EXIT, parseCommandLine, runCli, runDoctor, usage, type DoctorProject, type LoadedOperations } from "../../cli"

const status = pgEnum("status", ["draft", "done"])
const docs = pgTable("docs", {
  id: text("id").primaryKey(), tenantId: text("tenant_id"), ownerId: text("owner_id"), ref: uuid("ref"), title: varchar("title"), qty: integer("qty"),
  amount: doublePrecision("amount"), flag: boolean("flag"), due: date("due"), at: timestamp("at", { withTimezone: true }), state: status("state"), pad: char("pad", { length: 4 }), money: numeric("money", { mode: "number" }),
})
const columnMap = { id: docs.id, tenantId: docs.tenantId, ownerId: docs.ownerId, ref: docs.ref, title: docs.title, qty: docs.qty, amount: docs.amount, flag: docs.flag, due: docs.due, at: docs.at, state: docs.state, pad: docs.pad, money: docs.money }
const operators = ["equals", "notEquals", "in", "greaterThan", "lessThan", "between", "isNull", "isNotNull", "isTrue", "isFalse"] as const
const field = (key: string, type: "string" | "identifier" | "number" | "boolean" | "date" | "datetime") => ({ key, type, operators: [...operators] })
const catalog: AbacModuleCatalog = defineAbacModule({
  moduleKey: "m", actions: ["read", "create", "update", "delete", "other"], capabilities: [],
  fields: { ownerId: field("ownerId", "identifier"), ref: field("ref", "identifier"), title: field("title", "string"), qty: field("qty", "number"), amount: field("amount", "number"), flag: field("flag", "boolean"), due: field("due", "date"), at: field("at", "datetime"), state: field("state", "string"), pad: field("pad", "string"), money: field("money", "number"), ghost: field("ghost", "string") },
})
const entity = { name: "doc", tenantField: "tenantId", fields: Object.fromEntries(Object.keys(columnMap).map((name) => [name, {}])) as Record<string, object> }
const actions = { select: "read", insert: "create", update: "update", delete: "delete" }
const table: PgRowSecurityTable = { entity, table: docs, columnMap, catalog, actions }
const KEY = "wf-1".repeat(8)
const define = (overrides: Partial<PgRowSecurityOptions> = {}) => definePgRowSecurity({ appRole: "app", signingKey: KEY, tables: [table], ...overrides })

type Clause = Record<string, unknown>
function policy(conditions: Clause[], over: { id?: string; effect?: "allow" | "deny"; priority?: number; actions?: string[]; logic?: "AND" | "OR"; moduleKey?: string; scope?: AbacPolicy["source"] } = {}): AbacPolicy {
  return {
    source: over.scope ?? { policyId: over.id ?? "p", scopeType: "tenant_default" }, moduleKey: over.moduleKey ?? "m", effect: over.effect ?? "allow", priority: over.priority ?? 0,
    payload: { actions: over.actions ?? ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: over.logic ?? "AND", conditions }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { version: 1, read: [], write: [] } } as never,
  }
}
const select = (policies: AbacPolicy[], tables = [table]) => define({ tables }).generate(policies).policies.find((p) => p.name === "xonava_select")!.statement
/** The statement of one clause under one effect. */
const conditionSql = (clause: Clause, effect: "allow" | "deny" = "allow") => select([policy([clause], { effect })])

async function bundle(context: AbacContext, policies: AbacPolicy[], moduleKey = "m", moduleCatalog = catalog, mode: "tenant" | "platform" = "tenant"): Promise<VerifiedAbacPolicyBundle> {
  return createAbacBundle({ provider: { resolve: async () => policies }, mode, moduleKey, context, catalog: moduleCatalog })
}
const context = (value: ReturnType<typeof rowSecurityContext>) => JSON.parse(value) as { t: string | null; u: Record<string, string | null>; p: Record<string, string[]> }
const definition = { appRole: "app", tables: [table] }

describe("generated SQL", () => {
  const rows: AbacPolicy[] = [
    policy([{ field: "ownerId", operator: "equals", userAttr: "user.id" }], { id: "own", actions: ["read", "update", "create", "delete"] }),
    policy([{ field: "title", operator: "equals", value: "secret" }], { id: "deny", effect: "deny", priority: 1 }),
  ]

  it("turns on and forces row security, grants only the four commands, and holds no key", () => {
    const script = define({ maintenanceRole: "ops" }).generate(rows).sql
    for (const line of [
      "BEGIN;", "SET LOCAL standard_conforming_strings = on;", "ALTER TABLE \"docs\" ENABLE ROW LEVEL SECURITY;", "ALTER TABLE \"docs\" FORCE ROW LEVEL SECURITY;",
      "REVOKE ALL ON \"docs\" FROM PUBLIC, \"app\";", "GRANT SELECT, INSERT, UPDATE, DELETE ON \"docs\" TO \"app\", \"ops\";", "DROP POLICY IF EXISTS xonava_maintenance ON \"docs\";",
      "CREATE POLICY xonava_maintenance ON \"docs\" AS PERMISSIVE FOR ALL TO \"ops\"\n  USING (TRUE)\n  WITH CHECK (TRUE);", "COMMIT;",
      "REVOKE ALL ON xonava_rls.signing_key, xonava_rls.known_policy, xonava_rls.manifest FROM PUBLIC, \"app\";",
    ]) expect(script).toContain(line)
    expect(script).not.toContain(KEY)
    expect(script).not.toContain("GRANT USAGE ON SCHEMA \"")
    const plain = define().generate(rows)
    expect(plain.sql).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON \"docs\" TO \"app\";")
    expect(plain.policies.map((p) => p.name)).toEqual(["xonava_select", "xonava_insert", "xonava_update", "xonava_delete"])
  })

  it("writes USING and WITH CHECK as each command needs them", () => {
    const by = Object.fromEntries(define().generate(rows).policies.map((p) => [p.command, p.statement]))
    expect(by.select).toMatch(/FOR SELECT TO "app"\n {2}USING \(/)
    expect(by.select).not.toContain("WITH CHECK")
    expect(by.insert).not.toContain("USING")
    expect(by.insert).toContain("WITH CHECK (")
    expect(by.update).toContain("USING (")
    expect(by.update).toContain("WITH CHECK (")
    expect(by.delete).not.toContain("WITH CHECK")
    for (const p of define().generate(rows).policies) expect(p.hash).toBe(statementHash(p.statement))
  })

  it("joins the tenant, the known policies and the tiers, and leaves a command without an action closed", () => {
    const only = define({ tables: [{ ...table, actions: { select: "read" } }] }).generate(rows)
    expect(only.policies.map((p) => p.command)).toEqual(["select"])
    const statement = only.policies[0]!.statement
    const [own, deny] = [policyFingerprint(table, rows[0] as never, catalog.fields), policyFingerprint(table, rows[1] as never, catalog.fields)]
    expect(statement).toContain("\"docs\".\"tenant_id\" = (SELECT xonava_rls.tenant())\n    AND (SELECT xonava_rls.known('docs:read', ARRAY[")
    expect(statement).toContain(`(SELECT xonava_rls.has('docs:read', '${own}'))`)
    expect(statement).toContain(`(SELECT xonava_rls.has('docs:read', '${deny}'))`)
    // The higher-priority deny is evaluated first; the lower tier applies only when nothing above matched.
    expect(statement).toContain("(NOT ")
    const none = select([policy([], { actions: ["other"] })])
    expect(none).toContain("known('docs:read', ARRAY[]::text[]))\n    AND FALSE")
    expect(only.sql).toContain(`('docs:read', '${own}')`)
    expect(define().generate([]).sql).not.toContain("INSERT INTO xonava_rls.known_policy")
  })

  it("is the same whatever order the policies come in, ignores other modules and shares one template between callers", () => {
    const other = policy([], { moduleKey: "elsewhere" })
    expect(define().generate([rows[1]!, rows[0]!, other]).sql).toBe(define().generate(rows).sql)
    const role = { ...rows[1]!, source: { policyId: "role", scopeType: "role" as const, scopeRefId: "r1" } }
    expect(define().generate([...rows, role]).sql).toBe(define().generate(rows).sql)
  })

  it("keeps the actions of every policy that shares a template", () => {
    const one = policy([], { actions: ["read"] })
    const two = policy([], { actions: ["delete"], id: "p2" })
    const fingerprint = policyFingerprint(table, one as never, catalog.fields)
    const by = Object.fromEntries(define().generate([one, two]).policies.map((p) => [p.command, p.statement]))
    for (const command of ["select", "delete"]) expect(by[command]).toContain(fingerprint)
    expect(by.update).not.toContain(fingerprint)
  })

  it("quotes schema tables, grants the schema and keys by schema", () => {
    const scoped = pgSchema("app data").table("do\"cs", { id: text("id").primaryKey() })
    const made = define({ maintenanceRole: "ops", tables: [{ entity: { name: "x", fields: {} }, table: scoped, columnMap: { id: scoped.id }, catalog, actions: { select: "read" } }] }).generate([])
    expect(tableNames(scoped)).toEqual({ key: "app data.do\"cs", sql: "\"app data\".\"do\"\"cs\"" })
    expect(made.sql).toContain("GRANT USAGE ON SCHEMA \"app data\" TO \"app\", \"ops\";")
    expect(made.sql).toContain("known('app data.do\"cs:read'")
    // No tenant column: the scope is the policies alone.
    expect(made.policies[0]!.statement).not.toContain("tenant()")
  })

  it("compiles literals as the repository's compiler does, as quoted literals", () => {
    expect(conditionSql({ field: "title", operator: "equals", value: "a'b\\c" })).toContain("\"docs\".\"title\" = E'a''b\\\\c'")
    expect(conditionSql({ field: "qty", operator: "greaterThan", value: 2.5 })).toContain("\"docs\".\"qty\" > '2'")
    expect(conditionSql({ field: "qty", operator: "between", value: { from: 1.5, to: 3 } })).toMatch(/"docs"\."qty" >= '2'.*"docs"\."qty" <= '3'/)
    expect(conditionSql({ field: "amount", operator: "equals", value: 1 })).toContain("= 'NaN' AND NULL")
    expect(conditionSql({ field: "at", operator: "equals", value: "2026-01-01T05:30:00+05:30" })).toContain("'2026-01-01 00:00:00.000+00'")
    expect(conditionSql({ field: "flag", operator: "isTrue" })).toContain("\"docs\".\"flag\" = 'true'")
    expect(conditionSql({ field: "title", operator: "isNull" })).toContain("\"docs\".\"title\" is null")
    expect(conditionSql({ field: "title", operator: "in", values: ["a", "b"] })).toContain("in ('a', 'b')")
    expect(select([policy([])])).toContain("AND (TRUE AND TRUE))")
    expect(select([policy([], { logic: "OR" })])).toContain("AND (FALSE AND TRUE))")
  })

  it("reads a user attribute from the context, with the constant of the effect when it is unresolved", () => {
    const clause = { field: "ownerId", operator: "notEquals", userAttr: "user.branchId" }
    const attribute = "(SELECT xonava_rls.attr('branchId'))"
    expect(conditionSql(clause)).toContain(`(("docs"."owner_id" <> ${attribute}) AND ${attribute} IS NOT NULL)`)
    expect(conditionSql(clause, "deny")).toContain(`(("docs"."owner_id" <> ${attribute}) OR ${attribute} IS NULL)`)
    // The `value: "user.id"` spelling is the same clause.
    expect(select([policy([{ field: "ownerId", operator: "equals", value: "user.id" }])])).toContain("attr('id')) IS NOT NULL")
    // A uuid column is compared as text, with an implied equality its index can serve.
    expect(conditionSql({ field: "ref", operator: "equals", userAttr: "user.id" })).toMatch(/"docs"\."ref" = \(SELECT xonava_rls\.uuid_or_null\(\(SELECT xonava_rls\.attr\('id'\)\)\)\) AND .*format\('%s', "docs"\."ref"\)/)
    expect(conditionSql({ field: "ref", operator: "notEquals", userAttr: "user.id" })).not.toContain("uuid_or_null((SELECT xonava_rls.attr")
  })

  it("expands a list holding attributes as the application resolves it", () => {
    const clause = { field: "ownerId", operator: "in", values: ["x", "user.id", "user.roleId"] }
    const member = (name: string) => `("docs"."owner_id" = (SELECT xonava_rls.attr('${name}')))`
    const unresolved = (name: string) => `(SELECT xonava_rls.attr('${name}')) IS`
    expect(conditionSql(clause)).toContain(`(("docs"."owner_id" in ('x')) OR (${member("id")} AND ${unresolved("id")} NOT NULL) OR (${member("roleId")} AND ${unresolved("roleId")} NOT NULL))`)
    expect(conditionSql(clause, "deny")).toContain(`((("docs"."owner_id" in ('x')) OR ${member("id")} OR ${member("roleId")}) OR ${unresolved("id")} NULL OR ${unresolved("roleId")} NULL)`)
    expect(conditionSql({ field: "ownerId", operator: "in", values: ["user.id"] })).toContain(`((${member("id")} AND ${unresolved("id")} NOT NULL))`)
  })

  it("compares a uuid tenant column so that its index can serve it", () => {
    const uuids = pgTable("u", { id: text("id"), tenantId: uuid("tenant_id") })
    const made = define({ tables: [{ entity, table: uuids, columnMap: { id: uuids.id, tenantId: uuids.tenantId }, catalog, actions: { select: "read" } }] }).generate([])
    expect(made.policies[0]!.statement).toContain("\"u\".\"tenant_id\" = (SELECT xonava_rls.uuid_or_null(xonava_rls.tenant()))")
  })

  it("pins the search_path of every function", () => {
    const script = define().generate([]).sql
    const created = script.split("CREATE OR REPLACE FUNCTION").slice(1)
    expect(created.length).toBe(define().generate([]).functions.length)
    for (const statement of created) expect(statement.split("$body$")[0]).toContain("SET search_path = pg_catalog")
    expect(created[0]).toContain("SECURITY DEFINER")
  })
})

describe("what cannot be expressed exactly is refused", () => {
  const refused = (clause: Clause, message: RegExp, tables = [table]) => expect(() => select([policy([clause])], tables)).toThrow(message)

  it("refuses with a Fix rather than weaken", () => {
    refused({ field: "qty", operator: "equals", userAttr: "user.id" }, /cannot be expressed in SQL.*Fix/)
    refused({ field: "state", operator: "equals", userAttr: "user.id" }, /compare exactly with a session value\. Fix/)
    refused({ field: "pad", operator: "equals", userAttr: "user.id" }, /compare exactly.*Fix/)
    refused({ field: "ownerId", operator: "greaterThan", userAttr: "user.id" }, /cannot be expressed in SQL.*ordered scalar.*Fix/)
    refused({ field: "ghost", operator: "equals", value: "x" }, /does not map\. Fix/)
    refused({ field: "money", operator: "equals", value: 1 }, /DECIMAL or NUMERIC.*Fix/)
    refused({ field: "title", operator: "equals", value: "\u0000" }, /U\+0000.*Fix/)
    refused({ field: "title", operator: "equals", value: "\u0001xonava:x" }, /reserved control sequence.*Fix/)
    refused({ field: "title", operator: "contains", value: "x" }, /cannot be expressed in SQL/)
    refused({ field: "due", operator: "greaterThan", value: "2026-01-01" }, /cannot be expressed in SQL/)
    refused({ field: "title", operator: "equals", value: "x" }, /holds encoded values.*Fix/, [{ ...table, entity: { ...entity, fields: { title: { durableCodec: "secret" } } } }])
  })

  it("refuses a rule on a column that does not hold the value, or whose form it was not told", () => {
    const rule = policy([{ field: "title", operator: "equals", value: "x" }], { effect: "deny" })
    const over = (fields: Record<string, object>): PgRowSecurityTable => ({ ...table, entity: { ...entity, fields: { ...entity.fields, ...fields } } })
    expect(() => select([rule], [over({ title: { encrypted: true } })])).toThrow(/holds encrypted values.*Fix/)
    expect(() => select([rule], [over({ title: { encrypted: { blindIndex: { field: "pad" } } } })])).toThrow(/holds encrypted values.*Fix/)
    expect(() => select([rule], [over({ pad: { encrypted: { blindIndex: { field: "title" } } } })])).toThrow(/holds encrypted values.*Fix/)
    expect(() => select([rule], [over({ pad: { encrypted: true } })])).not.toThrow()
    expect(() => select([rule], [{ ...table, entity: { name: "doc", tenantField: "tenantId" } as never }])).toThrow(/does not list, so its stored form is unknown.*Fix/)
    expect(() => select([rule], [{ ...table, entity: { ...entity, fields: { id: {} } } }])).toThrow(/does not list, so its stored form is unknown.*Fix/)
  })

  it("stops recognising a policy when one of its fields becomes encrypted or encoded", async () => {
    const rule = policy([{ field: "title", operator: "equals", value: "x" }], { effect: "deny" })
    const made = await bundle({ userId: "u", tenantId: "t" }, [rule])
    const sent = (fields: Record<string, object>) => context(rowSecurityContext({ appRole: "app", tables: [{ ...table, entity: { ...entity, fields: { ...entity.fields, ...fields } } }] }, { scope: { kind: "tenant", tenantId: "t" }, bundles: [made] })).p["docs:read"]![0]
    const before = sent({})
    expect(sent({ pad: { encrypted: true } })).toBe(before)
    expect(new Set([before, sent({ title: { encrypted: true } }), sent({ title: { durableCodec: "c" } })]).size).toBe(3)
  })

  it("never shows its internal stand-ins in a message", () => {
    expect(() => select([policy([{ field: "due", operator: "equals", userAttr: "user.id" }])])).toThrow(/^(?!.*xonava:).*$/s)
  })

  it("refuses a definition that could not protect", () => {
    for (const [overrides, message] of [
      [{ appRole: "" }, /appRole/], [{ appRole: "x".repeat(64) }, /appRole/], [{ maintenanceRole: "app" }, /different role/], [{ maintenanceRole: "" }, /different role/],
      [{ tables: [] }, /no tables/], [{ tables: [table, table] }, /twice/], [{ tables: [{ ...table, entity: { name: "x", tenantField: "nope", fields: {} } }] }, /tenant column "nope"/],
    ] as const) expect(() => define(overrides as never)).toThrow(message)
    expect(() => select([], [{ ...table, actions: { select: "approve" } }])).toThrow(/catalog does not list. Fix/)
    const numbered = pgTable("n", { tenantId: integer("tenant_id") })
    expect(() => define({ tables: [{ entity, table: numbered, columnMap: { tenantId: numbered.tenantId }, catalog, actions: { select: "read" } }] }).generate([])).toThrow(/text, varchar or uuid tenant column.*Fix/)
    expect(quoteLiteral("a'b")).toBe("'a''b'")
  })

  it("is refused by the MySQL and D1 providers with a Fix", () => {
    expect(() => createD1({ rowSecurity: {} } as never)).toThrow(/D1 has no row level security.*Fix/)
    expect(() => createDrizzleMySqlPersistenceProvider({ rowSecurity: {} } as never)).toThrow(/MySQL has no row level security.*Fix/)
  })
})

describe("policy fingerprints", () => {
  const base = policy([{ field: "title", operator: "equals", value: "x" }])
  const of = (p: AbacPolicy, t: PgRowSecurityTable = table, fields = catalog.fields) => policyFingerprint(t, p as never, fields)

  it("changes with everything that decides the SQL, and with nothing else", () => {
    const reference = of(base)
    expect(reference).toMatch(/^[0-9a-f]{32}$/)
    expect(of({ ...base, source: { policyId: "other", scopeType: "role", scopeRefId: "r" } })).toBe(reference)
    expect(of(policy([{ field: "title", operator: "equals", value: "x" }], { actions: ["delete"] }))).toBe(reference)
    const renamed = pgTable("docs", { tenantId: text("tenant_id"), title: varchar("headline") })
    const retyped = pgTable("docs", { tenantId: text("tenant_id"), title: text("title") })
    const moved = pgTable("docs", { tenantId: text("org_id"), title: varchar("title") })
    const variants = [
      of(policy([{ field: "title", operator: "equals", value: "y" }])), of({ ...base, effect: "deny" }), of({ ...base, priority: 1 }),
      of(base, { ...table, columnMap: { ...columnMap, title: renamed.title } }), of(base, { ...table, columnMap: { ...columnMap, title: retyped.title } }),
      of(base, { ...table, columnMap: { ...columnMap, tenantId: moved.tenantId } }), of(base, { ...table, table: pgTable("docs2", { a: text("a") }) }),
      of(base, table, { ...catalog.fields, title: field("title", "identifier") }), of(base, { ...table, entity: { name: "doc", fields: entity.fields } }),
    ]
    expect(new Set([reference, ...variants]).size).toBe(variants.length + 1)
    // Fields referenced inside nested groups count too.
    const nested = policy([{ logic: "OR", conditions: [{ field: "title", operator: "isNull" }] } as never])
    expect(of(nested, { ...table, columnMap: { ...columnMap, title: renamed.title } })).not.toBe(of(nested))
  })
})

describe("the transaction context", () => {
  const source = [policy([{ field: "ownerId", operator: "equals", userAttr: "user.id" }], { actions: ["read", "delete"] })]
  const scope = { kind: "tenant" as const, tenantId: "t1" }

  it("carries the tenant, the attributes and the fingerprints of the active policies per command", async () => {
    const made = await bundle({ userId: "u1", roleId: "r1", branchId: null, tenantId: "t1" }, source)
    const fingerprint = policyFingerprint(table, source[0] as never, catalog.fields)
    expect(context(rowSecurityContext(definition, { scope, bundles: [made] }))).toEqual({
      t: "t1", u: { id: "u1", roleId: "r1", branchId: null, departmentId: null, tenantId: "t1" },
      p: { "docs:read": [fingerprint], "docs:create": [], "docs:update": [], "docs:delete": [fingerprint] },
    })
    // The application's fingerprint is the generated one.
    expect(select(source)).toContain(fingerprint)
    expect(context(rowSecurityContext(definition, { scope: { kind: "platform", platformKey: "p" }, bundles: [] }))).toEqual({ t: null, u: {}, p: {} })
  })

  it("coerces numbers and booleans as the application does, and refuses other values", async () => {
    const made = await bundle({ userId: 5 as never, roleId: true as never }, source)
    expect(context(rowSecurityContext(definition, { scope, bundles: [made] })).u).toMatchObject({ id: "5", roleId: "true", tenantId: null })
    const odd = await bundle({ userId: {} as never }, [])
    expect(() => rowSecurityContext(definition, { scope, bundles: [odd] })).toThrow(/attribute id of type object/)
  })

  it("refuses forged, copied and cast bundles, another tenant and mixed callers", async () => {
    const real = await bundle({ userId: "u1", tenantId: "t1" }, source)
    for (const forged of [{ ...real }, JSON.parse(JSON.stringify(real)), structuredClone(real), { moduleKey: "m", policies: [], context: {}, defaultEffect: "deny", securityDigest: "x" }, null]) {
      expect(() => rowSecurityContext(definition, { scope, bundles: [forged as VerifiedAbacPolicyBundle] })).toThrow(/not a verified production bundle.*Fix/)
    }
    expect(() => rowSecurityContext(definition, { scope: { kind: "tenant", tenantId: "t2" }, bundles: [real] })).toThrow(/another tenant/)
    expect(() => rowSecurityContext(definition, { scope: { kind: "platform", platformKey: "p" }, bundles: [real] })).toThrow(/another tenant/)
    expect(() => rowSecurityContext(definition, { scope: { kind: "tenant", tenantId: "" }, bundles: [] })).toThrow(/tenant id/)
    for (const other of [{ userId: "u2", tenantId: "t1" }, { userId: "u1", branchId: "b", tenantId: "t1" }]) {
      const second = await bundle(other, source)
      expect(() => rowSecurityContext(definition, { scope, bundles: [real, second] })).toThrow(/different callers/)
    }
    const otherModule = await bundle({ userId: "u1", tenantId: "t1" }, [], "n", { ...catalog, moduleKey: "n" })
    expect(Object.keys(context(rowSecurityContext(definition, { scope, bundles: [real, otherModule] })).p)).toEqual(["docs:read", "docs:create", "docs:update", "docs:delete"])
  })

  it("needs a key of 32 bytes and pads it as HMAC-SHA-256 does", () => {
    for (const signingKey of [undefined, "", "x".repeat(31), new Uint8Array(31)]) expect(() => define({ signingKey } as never).session(() => ({ scope, bundles: [] }))).toThrow(/at least 32 bytes.*Fix/)
    expect(() => definePgRowSecurity({ appRole: "app", tables: [table] }).session(() => ({ scope, bundles: [] }))).toThrow(/signingKey/)
    for (const key of [KEY, "k".repeat(64), "k".repeat(100), new Uint8Array(32).fill(7)]) {
      const { inner, outer } = signingKeyPads(key)
      const expected = createHmac("sha256", typeof key === "string" ? Buffer.from(key) : Buffer.from(key)).update("message").digest("hex")
      expect(createHash("sha256").update(outer).update(createHash("sha256").update(inner).update("message").digest()).digest("hex")).toBe(expected)
    }
  })

  const dialect = new PgDialect()
  function scripted(results: unknown[]) {
    const statements: { sql: string; params: unknown[] }[] = []
    const tx = { execute: async (query: SQL) => { statements.push(dialect.sqlToQuery(query)); return results.shift() } }
    return { statements, db: { transaction: async (work: (t: unknown) => unknown) => work(tx) } as never }
  }

  it("signs the context for the transaction and sets it locally, then runs the work", async () => {
    const made = await bundle({ userId: "u1", tenantId: "t1" }, source)
    const fake = scripted([{ rows: [{ binding: "7:1.5" }] }, { rows: [{ stale: null }] }])
    const stale = vi.fn()
    await expect(define({ onStale: stale }).transaction(fake.db, { scope, bundles: [made] }, async () => "done")).resolves.toBe("done")
    expect(fake.statements[0]!.sql).toContain("pg_backend_pid()::text || ':' || extract(epoch FROM pg_catalog.transaction_timestamp())::text AS binding")
    const { sql: text, params } = fake.statements[1]!
    expect(text).toContain("set_config('xonava.context', $1, true), set_config('xonava.mac', $2, true)")
    expect(params[0]).toBe(rowSecurityContext(definition, { scope, bundles: [made] }))
    expect(params[1]).toBe(createHmac("sha256", Buffer.from(KEY)).update(`7:1.5\n${params[0] as string}`).digest("hex"))
    expect(stale).not.toHaveBeenCalled()
  })

  it("reports stale keys, sorted, to the callback or as a process warning", async () => {
    const stale = vi.fn()
    await define({ onStale: stale }).transaction(scripted([[{ binding: "b" }], [{ stale: ["docs:update", "docs:read"] }]]).db, { scope, bundles: [] }, async () => 0)
    expect(stale).toHaveBeenCalledWith({ keys: ["docs:read", "docs:update"] })
    stale.mockClear()
    await define({ onStale: stale }).transaction(scripted([[{ binding: "b" }], [{ stale: [] }]]).db, { scope, bundles: [] }, async () => 0)
    expect(stale).not.toHaveBeenCalled()
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined)
    try {
      await define().transaction(scripted([[{ binding: "b" }], [{ stale: ["docs:read"] }]]).db, { scope, bundles: [] }, async () => 0)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("stale for docs:read: those rows are refused. Fix"), "XonavaRowSecurityStale")
    } finally { warn.mockRestore() }
  })

  it("sets nothing when the transaction cannot be identified", async () => {
    const fake = scripted([{ rows: [] }])
    await expect(define().transaction(fake.db, { scope, bundles: [] }, async () => 0)).rejects.toThrow(/transaction binding.*Fix/)
    expect(fake.statements).toHaveLength(1)
  })

  it("applies before every call of a provider, inside and outside a transaction, and runs nothing when it fails", async () => {
    const order: string[] = []
    const session = { apply: vi.fn(async () => { order.push("context") }) }
    const tx = { execute: async () => undefined, select: () => ({ from: () => ({ where: () => ({ limit: async () => { order.push("query"); return [] } }) }) }) }
    const db = { transaction: async (work: (t: unknown) => unknown) => { order.push("begin"); return work(tx) }, select: () => { throw new Error("outside a transaction") } }
    const descriptor = { name: "doc", primaryKey: "id", fields: { id: { type: "string" } } } as never
    const registry = { get: () => ({ table: docs, columnMap }) }
    const provider = createDrizzlePersistenceProvider({ db: db as never, registry, rowSecurity: session })
    const repository = provider.repository(descriptor) as unknown as { findById(id: string): Promise<unknown> }
    await repository.findById("a")
    await repository.findById("b")
    expect(order).toEqual(["begin", "context", "query", "begin", "context", "query"])
    order.length = 0
    await provider.runInTransaction(async (scoped) => { const inner = scoped.repository(descriptor) as unknown as typeof repository; await inner.findById("a"); await inner.findById("b") })
    expect(order).toEqual(["begin", "context", "query", "query"])
    order.length = 0
    session.apply.mockRejectedValueOnce(new Error("no context"))
    await expect(repository.findById("a")).rejects.toThrow()
    expect(order).toEqual(["begin"])
  })

  it("maps a row security refusal to forbidden, and any other 42501 to a persistence failure", () => {
    const failure = (message: string) => Object.assign(new Error(message), { code: "42501" })
    expect(normalizeDrizzleError(failure("new row violates row-level security policy for table \"docs\""), "postgresql")).toMatchObject({ code: "FORBIDDEN" })
    expect(normalizeDrizzleError(failure("permission denied for table docs"), "postgresql")).toMatchObject({ code: expect.not.stringContaining("FORBIDDEN") })
  })
})

/** A database that answers each inspection query with rows chosen by what it asks. */
function inspected(state: { installed?: boolean; manifest?: object[]; table?: object | undefined; policies?: object[]; hasKey?: boolean; role?: object[]; reachable?: object[]; user?: object; flags?: object; views?: object[] }): PgRowSecurityQuery {
  return {
    async query(text) {
      const rows = text.includes("IS NOT NULL AS ok") ? [{ ok: state.installed ?? true }]
        : text.includes("FROM xonava_rls.manifest") ? state.manifest ?? []
          : text.includes("relrowsecurity") ? (state.table === undefined ? [] : [state.table])
            : text.includes("FROM pg_policy") ? state.policies ?? []
              : text.includes("has_key()") ? [{ ok: state.hasKey ?? true }]
                : text.startsWith("SELECT rolname FROM pg_roles") ? state.role ?? [{ rolname: "app" }]
                  : text.includes("r.rolsuper") ? state.reachable ?? [{ name: "app" }]
                    : text.startsWith("SELECT current_user") ? [state.user ?? { name: "app", login: "app" }]
                      : text.includes("FROM pg_depend") ? state.views ?? []
                        : [state.flags ?? {}]
      return { rows: rows as Record<string, unknown>[] }
    },
  }
}

describe("drift, doctor and the commands", () => {
  const rowSecurity = define()
  const policies = [policy([])]
  const script = rowSecurity.generate(policies)
  const manifest = script.functions.map((fn) => ({ signature: fn.signature, statement_hash: fn.hash, intact: true }))
  const live = script.policies.map((p) => ({ name: p.name, comment: `xonava:${p.hash}:abc`, fingerprint: "abc" }))
  const healthy = { manifest, table: { enabled: true, forced: true }, policies: live }

  it("finds no difference in an applied database and passes three checks", async () => {
    await expect(rowSecurity.diff(policies, inspected(healthy))).resolves.toEqual([])
    const checks = await rowSecurity.check(policies, inspected(healthy))
    expect(checks.map((c) => [c.id, c.status, c.detail])).toEqual([["rls-roles", "pass", "ok"], ["rls-tables", "pass", "ok"], ["rls-drift", "pass", "ok"]])
  })

  it("names each difference", async () => {
    await expect(rowSecurity.diff(policies, inspected({ installed: false }))).resolves.toEqual([{ object: "xonava_rls", problem: "row security has not been applied to this database" }])
    const problems = async (state: object) => (await rowSecurity.diff(policies, inspected({ ...healthy, ...state }))).map((d) => `${d.object}: ${d.problem}`)
    expect(await problems({ manifest: [] })).toContain("xonava_rls.claims(): function is missing")
    expect(await problems({ manifest: [{ ...manifest[0], statement_hash: "0" }] })).toContain("xonava_rls.claims(): function was generated by another version")
    expect(await problems({ manifest: [{ ...manifest[0], intact: false }] })).toContain("xonava_rls.claims(): function was changed after it was applied")
    expect(await problems({ table: undefined })).toEqual(["docs: table does not exist"])
    expect(await problems({ table: { enabled: false, forced: false } })).toEqual(["docs: row level security is not enabled", "docs: row level security is not forced, so the owner bypasses it"])
    expect(await problems({ policies: live.slice(1) })).toEqual(["docs.xonava_select: policy is missing"])
    expect(await problems({ policies: [{ ...live[0], comment: "xonava:00:abc" }, ...live.slice(1)] })).toEqual([expect.stringContaining("xonava_select: policy is stale")])
    expect(await problems({ policies: [{ ...live[0], comment: null }, ...live.slice(1)] })).toEqual([expect.stringContaining("stale")])
    expect(await problems({ policies: [{ ...live[0], fingerprint: "def" }, ...live.slice(1)] })).toEqual(["docs.xonava_select: policy was changed after it was applied"])
    expect(await problems({ policies: [...live, { name: "open", comment: null }] })).toEqual(["docs.open: policy is not generated by the framework and can widen access"])
  })

  it("fails the role, table and key checks with what is wrong", async () => {
    const detail = async (state: object, id: string) => (await rowSecurity.check(policies, inspected({ ...healthy, ...state }))).find((c) => c.id === id)!
    expect(await detail({ role: [] }, "rls-roles")).toMatchObject({ status: "fail", detail: "role app does not exist", fix: expect.stringContaining("not superuser") })
    const roles = await detail({ reachable: [{ name: "app", superuser: true, bypass: true, createrole: true }, { name: "boss", bypass: true }, { name: "pg_read_all_data" }, { name: "pg_monitor" }] }, "rls-roles")
    expect(roles.detail).toBe("role app is a superuser; role app has BYPASSRLS; role app has CREATEROLE; role app is a member of boss, which has BYPASSRLS; role app is a member of pg_read_all_data")
    const maintained = define({ maintenanceRole: "ops" })
    expect((await maintained.check(policies, inspected({ ...healthy, reachable: [{ name: "ops" }] })))[0]!.detail).toContain("member of the maintenance role ops")
    for (const user of [{ name: "app", login: "root" }, { name: "root", login: "app" }]) expect((await detail({ user }, "rls-roles")).detail).toContain("not app")
    const tables = await detail({ flags: { owns: true, truncate: true, refs: true, children: true }, views: [{ view: "v" }] }, "rls-tables")
    expect(tables.detail).toBe("app owns docs (or is a member of its owner); app may TRUNCATE docs, which row security does not restrict; app has REFERENCES or TRIGGER on docs; app can read a partition or child table of docs directly, past its policies; app can read view v, which does not apply the caller's row security")
    expect((await detail({ flags: { trigger: true } }, "rls-tables")).detail).toContain("REFERENCES or TRIGGER")
    expect(await detail({ hasKey: false }, "rls-drift")).toMatchObject({ status: "fail", detail: "xonava_rls.signing_key: no signing key is installed, so every row is refused", fix: expect.stringContaining("rls sql") })
    expect((await detail({ installed: false }, "rls-drift")).detail).toBe("xonava_rls: row security has not been applied to this database")
  })

  it("installs the key as the two pads", async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    await rowSecurity.installSigningKey({ query })
    const { inner, outer } = signingKeyPads(KEY)
    expect(query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO xonava_rls.signing_key"), [inner, outer])
  })

  const config = (dialect: string) => ({ environment: { persistence: { dialect, capabilities: {} }, services: {}, auditSinkFactory: {} }, operator: () => ({}), authorize: () => ({ allowed: true }) }) as unknown as OperationsConfig
  const project = (state: object = healthy): DoctorProject => ({ rowSecurity: pgRowSecurityProject({ rowSecurity, policies: () => policies, db: inspected(state) }) })
  async function cli(argv: string[], loaded: LoadedOperations) {
    const out: string[] = []; const err: string[] = []
    const code = await runCli(["--config", "c", ...argv], { stdout: (t) => out.push(t), stderr: (t) => err.push(t), signal: new AbortController().signal, loadConfig: async () => loaded })
    return { code, out: out.join(""), err: err.join("") }
  }

  it("prints the script and compares it", async () => {
    const loaded = { config: config("postgresql"), project: project() }
    expect(await cli(["rls", "sql"], loaded)).toEqual({ code: EXIT.ok, out: script.sql, err: "" })
    expect(JSON.parse((await cli(["rls", "sql", "--json"], loaded)).out)).toMatchObject({ ok: true, action: "rls.sql", result: { sql: script.sql } })
    expect(await cli(["rls", "diff"], loaded)).toMatchObject({ code: EXIT.ok, out: "The database matches the generated row level security.\n" })
    const drifted = { config: config("postgresql"), project: project({ ...healthy, policies: live.slice(2) }) }
    expect(await cli(["rls", "diff"], drifted)).toMatchObject({ code: EXIT.findings, out: "docs.xonava_select: policy is missing\ndocs.xonava_insert: policy is missing\n" })
    expect(JSON.parse((await cli(["rls", "diff", "--json"], drifted)).out)).toMatchObject({ ok: false, action: "rls.diff", exitCode: 9, result: { differences: [{ object: "docs.xonava_select" }, { object: "docs.xonava_insert" }] } })
  })

  it("refuses other databases, a missing project entry and a wrong command line", async () => {
    for (const dialect of ["mysql", "d1"]) expect(await cli(["rls", "sql"], { config: config(dialect), project: project() })).toMatchObject({ code: EXIT.configuration, err: expect.stringContaining("PostgreSQL feature") })
    expect(await cli(["rls", "diff"], { config: config("postgresql") })).toMatchObject({ code: EXIT.configuration, err: expect.stringContaining("no `rowSecurity`") })
    for (const argv of [["rls"], ["rls", "apply"], ["rls", "sql", "x"], ["rls", "diff", "--yes"]]) expect(() => parseCommandLine(["--config", "c", ...argv])).toThrow(/Fix/)
    expect(usage()).toContain("rls sql")
    expect(usage()).toContain("rls diff")
  })

  it("adds its checks to doctor, and fails them on another database or when they cannot run", async () => {
    const run = (dialect: string, made: DoctorProject, signal?: AbortSignal) => runDoctor({ config: config(dialect), project: made, status: async () => ({}) as never, ...(signal ? { signal } : {}) })
    expect((await run("postgresql", project())).checks.filter((c) => c.id.startsWith("rls")).map((c) => c.status)).toEqual(["pass", "pass", "pass"])
    expect((await run("postgresql", {})).checks.filter((c) => c.id.startsWith("rls"))).toEqual([])
    expect((await run("mysql", project())).checks.find((c) => c.id === "rls")).toMatchObject({ status: "fail", detail: expect.stringContaining("provider is mysql"), fix: expect.any(String) })
    const broken: DoctorProject = { rowSecurity: { sql: async () => "", diff: async () => [], check: async () => { throw new Error("boom\nstack") } } }
    expect((await run("postgresql", broken)).checks.find((c) => c.id === "rls")).toMatchObject({ status: "fail", detail: "it could not be checked: boom" })
    const aborted = new AbortController(); aborted.abort()
    await expect(run("postgresql", broken, aborted.signal)).rejects.toThrow("boom")
  })
})
