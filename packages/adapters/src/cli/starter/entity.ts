import { UsageError } from "../args"
import type { PlannedFile } from "./files"
import { validateEntityName, type FieldSpec, type StarterDatabase } from "./names"

export interface MigrationFile {
  readonly file: string
  readonly sql: string
}

export interface EntityPlanInput {
  readonly database: StarterDatabase
  readonly name: string
  readonly fields: readonly FieldSpec[]
  /** The application's own migrations, as they are on disk. */
  readonly migrations: readonly MigrationFile[]
}

export interface EntityPlan {
  readonly files: readonly PlannedFile[]
  /** What the command cannot do safely, in the order to do it. */
  readonly wiring: readonly string[]
}

/** How each database spells the columns of a generated table: the builder's name and the expression for one column. */
interface Dialect {
  readonly module: string
  readonly table: string
  readonly adapter: string
  /** The builder names the expressions use, so the import lists only what the table needs. */
  readonly builders: { readonly text: string; readonly integer: string; readonly boolean: string }
  readonly sql: { readonly text: string; readonly integer: string; readonly boolean: string; readonly id: string }
  /** The expression for one column, without the NOT NULL or default modifiers. */
  column(builder: keyof Dialect["builders"], column: string): string
  /** A key column (id, tenant_id, owner_id): the builder it uses, and the expression for it. */
  readonly key: { readonly builder: string; expression(column: string): string }
}

const DIALECTS: Readonly<Record<StarterDatabase, Dialect>> = {
  pg: {
    module: "drizzle-orm/pg-core", table: "pgTable", adapter: "@xonava/adapters/drizzle-pg",
    builders: { text: "text", integer: "integer", boolean: "boolean" },
    sql: { text: "text", integer: "integer", boolean: "boolean", id: "text" },
    column: (builder, column) => `${builder === "boolean" ? "boolean" : builder === "integer" ? "integer" : "text"}("${column}")`,
    key: { builder: "text", expression: (column) => `text("${column}")` },
  },
  mysql: {
    module: "drizzle-orm/mysql-core", table: "mysqlTable", adapter: "@xonava/adapters/drizzle-mysql",
    builders: { text: "varchar", integer: "int", boolean: "boolean" },
    sql: { text: "VARCHAR(255)", integer: "INT", boolean: "BOOLEAN", id: "VARCHAR(128)" },
    column: (builder, column) => (builder === "text" ? `varchar("${column}", { length: 255 })` : builder === "integer" ? `int("${column}")` : `boolean("${column}")`),
    key: { builder: "varchar", expression: (column) => `varchar("${column}", { length: 128 })` },
  },
  d1: {
    module: "drizzle-orm/sqlite-core", table: "sqliteTable", adapter: "@xonava/adapters/drizzle-d1",
    builders: { text: "text", integer: "integer", boolean: "integer" },
    sql: { text: "text", integer: "integer", boolean: "integer", id: "text" },
    column: (builder, column) => (builder === "boolean" ? `integer("${column}", { mode: "boolean" })` : `${builder}("${column}")`),
    key: { builder: "text", expression: (column) => `text("${column}")` },
  },
}

const SAMPLE: Readonly<Record<string, string>> = { string: `"sample"`, integer: "1", boolean: "false" }
const ABAC_TYPE: Readonly<Record<string, string>> = { string: "string", integer: "number", boolean: "boolean" }

/** The tables the existing migrations create, read from their CREATE TABLE statements (case and IF NOT EXISTS ignored). */
export function tablesCreatedBy(migrations: readonly MigrationFile[]): Set<string> {
  const tables = new Set<string>()
  for (const migration of migrations) {
    for (const match of migration.sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?/gi)) tables.add(match[1]!.toLowerCase())
  }
  return tables
}

/** The number the next migration takes: one more than the highest numbered file, as four digits. */
export function nextMigrationNumber(migrations: readonly MigrationFile[]): string {
  let highest = 0
  for (const migration of migrations) {
    const match = /^(\d{4})_/.exec(migration.file)
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  return String(highest + 1).padStart(4, "0")
}

/** The table: the framework's identity, tenant, owner and version columns, then the entity's own fields. */
function tableSource(database: StarterDatabase, name: string, fields: readonly FieldSpec[]): { imports: string; body: string } {
  const dialect = DIALECTS[database]
  const used = new Set<string>([dialect.table])
  const plain = (builder: keyof Dialect["builders"], column: string) => {
    used.add(dialect.builders[builder])
    return dialect.column(builder, column)
  }
  used.add(dialect.key.builder)
  const lines = [
    `  id: ${dialect.key.expression("id")}.primaryKey(),`,
    `  tenantId: ${dialect.key.expression("tenant_id")}.notNull(),`,
    `  ownerId: ${dialect.key.expression("owner_id")}.notNull(),`,
  ]
  for (const field of fields) {
    const builder = field.type === "string" ? "text" : field.type === "integer" ? "integer" : "boolean"
    const expression = plain(builder, field.column)
    lines.push(`  ${field.name}: ${expression}.notNull()${field.type === "boolean" ? ".default(false)" : ""},`)
  }
  lines.push(`  version: ${plain("integer", "version")}.notNull(),`)
  return {
    imports: `import { ${[...used].sort().join(", ")} } from "${dialect.module}"`,
    body: `export const ${name}Table = ${dialect.table}("${name}", {\n${lines.join("\n")}\n})`,
  }
}

function entitySource(database: StarterDatabase, name: string, fields: readonly FieldSpec[]): string {
  const { imports, body } = tableSource(database, name, fields)
  const { adapter } = DIALECTS[database]
  const abacFields = fields.map((field) => `    ${field.name}: { key: "${field.name}", type: "${ABAC_TYPE[field.type]}", operators: ["equals"] },`).join("\n")
  const sample = fields.map((field) => `${field.name}: ${SAMPLE[field.type]}`).join(", ")
  return [
    imports,
    `import { defineDrizzleEntity } from "${adapter}"`,
    `import { createAbacBundle, defineAbacModule, type AbacPolicy } from "@xonava/core/domain"`,
    `import { registry } from "./task.js"`,
    "",
    "// --- table",
    body,
    "",
    "// --- entity",
    `export const MODULE_KEY = "app.${name}"`,
    "",
    `export const ${name}Entity = defineDrizzleEntity(${name}Table, {`,
    "  registry,",
    "  moduleKey: MODULE_KEY,",
    `  entity: { name: "${name}", fields: { id: { type: "uuid" } } },`,
    `  entityScope: { kind: "tenant" },`,
    "  // Members hold no capability strings: the ABAC policy below decides each row. This skips only the capability-key check.",
    "  policy: { skipCapabilityCheck: true },",
    "  cache: false,",
    "  audit: false,",
    "}).definition",
    "",
    "// --- access: deny by default",
    `export const ${name}Actions = ["read", "create", "update", "delete"]`,
    "",
    `export const ${name}Catalog = defineAbacModule({`,
    "  moduleKey: MODULE_KEY,",
    `  actions: ${name}Actions,`,
    "  capabilities: [],",
    "  fields: {",
    `    id: { key: "id", type: "identifier", operators: ["equals"] },`,
    `    ownerId: { key: "ownerId", type: "identifier", operators: ["equals"] },`,
    `    version: { key: "version", type: "number", operators: ["equals"] },`,
    abacFields,
    "  },",
    "})",
    "",
    "// No policy is listed, so every action is refused. To let each member act on the rows they own, list an allow policy here.",
    "// The ownership policy of src/authorization.ts is the full example; copy its shape with this module's actions:",
    "//   { source: { policyId: \"members-own-" + name + "\", scopeType: \"tenant_default\" }, moduleKey: MODULE_KEY, effect: \"allow\", priority: 10,",
    `//     payload: { actions: ${name}Actions, capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "ownerId", operator: "equals", userAttr: "user.id" }] }, userFilters: { logic: "AND", conditions: [] } } } },`,
    `export const ${name}Policies: AbacPolicy[] = []`,
    "",
    `export function ${name}Bundle(member: { userId: string; tenantId: string }) {`,
    `  return createAbacBundle({ provider: { async resolve() { return ${name}Policies } }, mode: "tenant", moduleKey: MODULE_KEY, catalog: ${name}Catalog, context: member })`,
    "}",
    "",
    `// A sample row for the tests: ${sample}`,
    "",
  ].join("\n")
}

function testSource(name: string, fields: readonly FieldSpec[]): string {
  const sample = fields.map((field) => `${field.name}: ${SAMPLE[field.type]}`).join(", ")
  return [
    `import { describe, it } from "vitest"`,
    `import { expectAbacDecision } from "@xonava/testing/abac"`,
    `import { ${name}Actions, ${name}Bundle } from "../src/${name}.js"`,
    "",
    `describe("${name} policy", () => {`,
    `  it("denies every action by default, even to the member who owns the row", async () => {`,
    `    const bundle = await ${name}Bundle({ userId: "alice", tenantId: "acme" })`,
    `    const record = { id: "r1", tenantId: "acme", ownerId: "alice", version: 1, ${sample} }`,
    `    for (const action of ${name}Actions) expectAbacDecision({ bundle, action, record, write: false }, { allowed: false })`,
    "  })",
    "})",
    "",
  ].join("\n")
}

/** The migration: one statement per line, as every migration runner requires. */
function migrationSource(database: StarterDatabase, name: string, fields: readonly FieldSpec[]): string {
  const sql = DIALECTS[database].sql
  const columns = [
    `id ${sql.id} PRIMARY KEY`,
    `tenant_id ${sql.id} NOT NULL`,
    `owner_id ${sql.id} NOT NULL`,
    ...fields.map((field) => {
      const type = field.type === "string" ? sql.text : field.type === "integer" ? sql.integer : sql.boolean
      const fallback = field.type === "boolean" ? ` DEFAULT ${database === "d1" ? "0" : "FALSE"}` : ""
      return `${field.column} ${type} NOT NULL${fallback}`
    }),
    `version ${sql.integer} NOT NULL`,
  ]
  return [
    `CREATE TABLE IF NOT EXISTS ${name} (${columns.join(", ")});`,
    // MySQL has no CREATE INDEX IF NOT EXISTS; the migration record stops a second run.
    `CREATE INDEX ${database === "mysql" ? "" : "IF NOT EXISTS "}${name}_tenant_owner_idx ON ${name} (tenant_id, owner_id);`,
    "",
  ].join("\n")
}

/** Plans one entity: its module (table, entity, default-deny access), its migration and its test. Refuses what it cannot do safely. */
export function planEntity(input: EntityPlanInput): EntityPlan {
  const name = validateEntityName(input.name)
  if (tablesCreatedBy(input.migrations).has(name)) throw new UsageError(`A migration already creates the table "${name}", so a second entity would clash with it. Fix: choose another name, or use the existing table.`)
  const number = nextMigrationNumber(input.migrations)
  const migrationFile = `migrations/${number}_${name}.sql`
  const files: PlannedFile[] = [
    { path: `src/${name}.ts`, content: entitySource(input.database, name, input.fields) },
    { path: migrationFile, content: migrationSource(input.database, name, input.fields) },
    { path: `test/${name}.test.ts`, content: testSource(name, input.fields) },
  ]
  const wiring = [
    `1. src/app.ts: import { ${name}Entity } from "./${name}.js", then mount its routes next to the tasks routes:`,
    `   app.route("/${name}", createHonoCrudApp(CRUD(${name}Entity, runtime), adapter))`,
    `2. src/authorization.ts: in resolveAbacBundle, answer for "app.${name}" with ${name}Bundle({ userId, tenantId }) before the module check;`,
    `   in resolveModuleAuthorizationFacts, add "app.${name}" to enabledModuleKeys and to enabledModuleActions (read, create, update, delete).`,
    `3. src/${name}.ts: list an allow policy in ${name}Policies only where members should act. Until then every action is refused.`,
    `4. Apply ${migrationFile} with ${input.database === "d1" ? "npm run dev" : "npm run migrate"}, then run npm test.`,
  ]
  return { files, wiring }
}
