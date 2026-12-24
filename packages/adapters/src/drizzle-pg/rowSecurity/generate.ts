import { createHash } from "node:crypto"
import { sql, type AnyColumn, type SQL } from "drizzle-orm"
import { getTableConfig } from "drizzle-orm/pg-core"
import {
  ConfigurationError, buildTieredPolicyOutcome, normalizeAbacPolicy,
  type AbacContext, type AbacPolicy, type NormalizedAbacPolicy, type PredicateCondition, type PredicateNode,
} from "@xonava/core/domain"
import { DrizzlePredicateCompiler } from "../../drizzle-shared/predicateCompiler"
import {
  ROW_SECURITY_COMMANDS, ROW_SECURITY_SCHEMA, assertRowSecurityDefinition, policyFingerprint, quoteIdentifier, sqlTypeName, storedForm, tableNames,
  tenantColumnOf, type PgRowSecurityCommand, type PgRowSecurityDefinition, type PgRowSecurityTable,
} from "./definition"
import { ROW_SECURITY_FUNCTIONS } from "./functions"

export interface PgRowSecurityPolicyStatement {
  /** `schema.table` or `table`. */
  readonly table: string
  readonly tableSql: string
  readonly name: string
  readonly command: PgRowSecurityCommand | "all"
  readonly statement: string
  /** Hash of `statement`, recorded on the live policy. */
  readonly hash: string
}

export interface PgRowSecurityScript {
  /** The whole script, in one transaction. It holds no secret. */
  readonly sql: string
  readonly policies: readonly PgRowSecurityPolicyStatement[]
  readonly functions: readonly { readonly name: string; readonly signature: string; readonly hash: string }[]
}

export const statementHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32)

export function quoteLiteral(value: string): string {
  if (value.includes("\u0000")) throw new ConfigurationError("A policy value holds U+0000, which PostgreSQL text cannot contain. Fix: remove it from the policy.")
  const quoted = value.replaceAll("'", "''")
  return value.includes("\\") ? `E'${quoted.replaceAll("\\", "\\\\")}'` : `'${quoted}'`
}

/** The session attributes a policy may refer to (`user.<name>`), as the context carries them. */
export const CONTEXT_ATTRIBUTES = ["id", "roleId", "branchId", "departmentId", "tenantId"] as const
type ContextAttribute = typeof CONTEXT_ATTRIBUTES[number]

/** Stand-ins the policy compiler substitutes for user attributes. A literal policy value cannot hold them: it is refused below. */
const MARK = "\u0001xonava:"
const marker = (name: ContextAttribute): string => `${MARK}${name}`
const MARKER_CONTEXT: AbacContext = { userId: marker("id"), roleId: marker("roleId"), branchId: marker("branchId"), departmentId: marker("departmentId"), tenantId: marker("tenantId") }
const attributeOf = (value: unknown): ContextAttribute | undefined =>
  typeof value === "string" && value.startsWith(MARK) ? CONTEXT_ATTRIBUTES.find((name) => marker(name) === value) : undefined

const attributeSql = (name: ContextAttribute): string => `(SELECT ${ROW_SECURITY_SCHEMA}.attr('${name}'))`

/** Renders compiler output as literal SQL. node-postgres sends parameters as untyped text, which an untyped literal reproduces exactly. */
function render(expression: SQL<unknown>, substitute: (value: unknown) => string | undefined): string {
  const query = expression.toQuery({
    escapeName: quoteIdentifier,
    escapeParam: (index) => `\u0002${index}\u0002`,
    escapeString: quoteLiteral,
    casing: { getColumnCasing: (column: { name: string }) => column.name } as never,
  })
  return query.sql.replace(/\u0002(\d+)\u0002/g, (_, index: string) => {
    const value: unknown = query.params[Number(index)]
    const replaced = substitute(value)
    if (replaced !== undefined) return replaced
    if (typeof value === "string") return quoteLiteral(value)
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return quoteLiteral(String(value))
    throw new ConfigurationError(`A policy value cannot be written as a SQL literal (${value === null ? "null" : typeof value}). Fix: compare the column with a string, number or boolean.`)
  })
}

const UNIQUE_MARK = /\u0001xonava:/

interface Compile {
  readonly entry: PgRowSecurityTable
  readonly effect: "allow" | "deny"
  readonly policyId: string
  readonly compiler: DrizzlePredicateCompiler
}

const columnFor = (at: Compile, field: string): AnyColumn => {
  const column = Object.hasOwn(at.entry.columnMap, field) ? at.entry.columnMap[field] : undefined
  if (column === undefined) throw new ConfigurationError(`Policy "${at.policyId}" reads field "${field}", which table "${tableNames(at.entry.table).key}" does not map. Fix: add it to columnMap.`)
  // Without the descriptor's own word on the field, an encoded or encrypted column would be compared as if it held the value.
  if (at.entry.entity.fields === undefined || !Object.hasOwn(at.entry.entity.fields, field)) throw new ConfigurationError(`Policy "${at.policyId}" reads field "${field}", which the entity declared for table "${tableNames(at.entry.table).key}" does not list, so its stored form is unknown. Fix: pass the registered entity descriptor as \`entity\`.`)
  const stored = storedForm(at.entry, field)
  if (stored !== undefined) throw new ConfigurationError(`Policy "${at.policyId}" reads field "${field}", whose column holds ${stored} values the database cannot compare. Fix: write the condition on a field ${stored === "encoded" ? "without a durable codec" : "that is not encrypted"}.`)
  return column
}

function compileLeaf(at: Compile, condition: PredicateCondition): string {
  const compiled = at.compiler.compileWhere({ ...condition })
  return render(compiled, (value) => {
    const name = attributeOf(value)
    if (name !== undefined) return attributeSql(name)
    if (typeof value === "string" && UNIQUE_MARK.test(value)) throw new ConfigurationError(`Policy "${at.policyId}" holds a reserved control sequence in a value. Fix: remove it.`)
    return undefined
  })
}

/**
 * A comparison with a user attribute (`eq`, `neq`, or one `in` member: the normaliser refuses every other operator on the string fields
 * an attribute fits). The column must compare a session text value exactly as the application compares it with a bound one.
 */
function attributeComparison(at: Compile, condition: PredicateCondition, name: ContextAttribute): string {
  const column = columnFor(at, condition.field)
  const type = sqlTypeName(column)
  const enumColumn = String((column as { columnType?: unknown }).columnType ?? "").startsWith("PgEnum")
  if (enumColumn || !(/^(text|varchar|character varying)\b/.test(type) || type === "uuid") || (column as { dataType?: unknown }).dataType !== "string") {
    throw new ConfigurationError(`Policy "${at.policyId}" compares field "${condition.field}" (${type}) with user.${name}; only text, varchar and uuid columns compare exactly with a session value. Fix: use such a column, or write the value into the policy.`)
  }
  const compared = compileLeaf(at, condition)
  if (type !== "uuid" || condition.op !== "eq") return compared
  // The column is compared as text, which no index on it serves. This implied equality does: a uuid's text form is canonical, so
  // whenever the comparison is true the column equals the attribute read as a uuid, and it is FALSE or NULL only when the whole is.
  return `(${tableNames(at.entry.table).sql}.${quoteIdentifier(column.name)} = (SELECT xonava_rls.uuid_or_null(${attributeSql(name)})) AND ${compared})`
}

/**
 * A clause whose attribute is unresolved is the fail-closed constant of the policy's effect, whatever its operator, as in the
 * application. Written with AND and OR rather than CASE, so that an allowed comparison stays a condition an index can serve: a
 * comparison with a NULL attribute is NULL, and `NULL AND FALSE` is FALSE, `NULL OR TRUE` is TRUE.
 */
const whenResolved = (at: Compile, names: readonly ContextAttribute[], otherwise: string): string =>
  at.effect === "deny"
    ? `(${otherwise} OR ${names.map((name) => `${attributeSql(name)} IS NULL`).join(" OR ")})`
    : `(${otherwise} AND ${names.map((name) => `${attributeSql(name)} IS NOT NULL`).join(" AND ")})`

function compileCondition(at: Compile, condition: PredicateCondition): string {
  if (condition.op === "memberIncludes") throw new ConfigurationError(`Policy "${at.policyId}" asks the membership "${condition.field}", which row-level security cannot express. Fix: keep this policy out of the row-security definition of the table.`)
  columnFor(at, condition.field)
  if (condition.op === "in" && Array.isArray(condition.value)) {
    const members = condition.value as readonly unknown[]
    const names = [...new Set(members.map(attributeOf).filter((name): name is ContextAttribute => name !== undefined))]
    if (names.length === 0) return compileLeaf(at, condition)
    const literals = members.filter((member) => attributeOf(member) === undefined)
    const parts = literals.length === 0 ? [] : [compileLeaf(at, { ...condition, value: literals as never })]
    const comparisons = names.map((name) => ({ name, sql: attributeComparison(at, { ...condition, op: "eq", value: marker(name) }, name) }))
    // An unresolved member grants nothing under allow (it is dropped) and applies the whole clause under deny.
    if (at.effect === "deny") return whenResolved(at, names, `(${[...parts, ...comparisons.map((c) => c.sql)].join(" OR ")})`)
    return `(${[...parts, ...comparisons.map((c) => whenResolved(at, [c.name], c.sql))].join(" OR ")})`
  }
  const name = attributeOf(condition.value)
  if (name !== undefined) return whenResolved(at, [name], attributeComparison(at, condition, name))
  return compileLeaf(at, condition)
}

function compileNode(at: Compile, node: PredicateNode): string {
  switch (node.kind) {
    case "literal": return node.value ? "TRUE" : "FALSE"
    case "condition": return compileCondition(at, node)
    case "not": return `(NOT ${compileNode(at, node.filter)})`
    case "and": return node.filters.length === 0 ? "TRUE" : `(${node.filters.map((child) => compileNode(at, child)).join(" AND ")})`
    case "or": return node.filters.length === 0 ? "FALSE" : `(${node.filters.map((child) => compileNode(at, child)).join(" OR ")})`
  }
}

interface Template { readonly fingerprint: string; readonly policy: NormalizedAbacPolicy; readonly match: string; readonly actions: Set<string> }

/** The distinct templates of a table: policies that differ only in who they apply to (or their id) share one. */
function templatesFor(entry: PgRowSecurityTable, policies: readonly AbacPolicy[]): Template[] {
  const templates = new Map<string, Template>()
  const compiler = new DrizzlePredicateCompiler(entry.columnMap, { dialect: "postgres" })
  for (const source of policies) {
    if (source.moduleKey !== entry.catalog.moduleKey) continue
    const result = normalizeAbacPolicy({ policy: source, catalog: entry.catalog, context: MARKER_CONTEXT })
    if (!result.success) {
      throw new ConfigurationError(`Policy "${source.source.policyId}" cannot be expressed in SQL: ${result.errors.map((error) => error.message.split(MARK).join("user.")).join("; ")} Fix: correct the policy; a condition on a user attribute needs a text, identifier or string field.`)
    }
    const policy = result.policy
    const fingerprint = policyFingerprint(entry, policy, entry.catalog.fields)
    // One template can stand for policies of different actions.
    const existing = templates.get(fingerprint)
    if (existing !== undefined) {
      for (const action of policy.payload.actions) existing.actions.add(action)
      continue
    }
    const at: Compile = { entry, effect: policy.effect, policyId: policy.source.policyId, compiler }
    templates.set(fingerprint, { fingerprint, policy, match: compileNode(at, policy.compiledConditions), actions: new Set(policy.payload.actions) })
  }
  // Sorted, so the same policy set always generates the same text, whatever order a provider returns it in.
  return [...templates.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1))
}

const textArray = (values: readonly string[]): string => `ARRAY[${values.map(quoteLiteral).join(", ")}]::text[]`

function tenantClause(entry: PgRowSecurityTable): string | undefined {
  const column = tenantColumnOf(entry)
  if (column === undefined) return undefined
  const type = sqlTypeName(column)
  const tenant = `(SELECT ${ROW_SECURITY_SCHEMA}.tenant())`
  // The canonical text form only: it is what the application's comparison matches, and it keeps the tenant index usable.
  if (type === "uuid") return `${render(sql`${column}`, () => undefined)} = (SELECT ${ROW_SECURITY_SCHEMA}.uuid_or_null(${ROW_SECURITY_SCHEMA}.tenant()))`
  if (!/^(text|varchar|character varying)\b/.test(type)) throw new ConfigurationError(`Row security needs a text, varchar or uuid tenant column; "${tableNames(entry.table).key}" has ${type}. Fix: change the column type.`)
  return `${render(sql`${column}`, () => undefined)} = ${tenant}`
}

/** The rows one command may see or write: the tenant, then the application's tiered scope over the policies the caller says are active. */
function scopeExpression(entry: PgRowSecurityTable, action: string, templates: readonly Template[]): { readonly expression: string; readonly known: readonly string[]; readonly key: string } {
  const key = `${tableNames(entry.table).key}:${action}`
  const applicable = templates.filter((template) => template.actions.has(action))
  const literal = quoteLiteral(key)
  const tiers = applicable.length === 0 ? "FALSE" : buildTieredPolicyOutcome<Template, string>({
    policies: applicable,
    getPriority: (template) => template.policy.priority,
    getEffect: (template) => template.policy.effect,
    getMatch: (template) => `((SELECT ${ROW_SECURITY_SCHEMA}.has(${literal}, '${template.fingerprint}')) AND ${template.match})`,
    ops: {
      alwaysTrue: () => "TRUE",
      alwaysFalse: () => "FALSE",
      and: (parts) => (parts.length === 0 ? "TRUE" : `(${parts.join(" AND ")})`),
      or: (parts) => (parts.length === 0 ? "FALSE" : `(${parts.join(" OR ")})`),
      not: (part) => `(NOT ${part})`,
    },
  })
  const known = applicable.map((template) => template.fingerprint)
  const tenant = tenantClause(entry)
  const clauses = [...(tenant === undefined ? [] : [tenant]), `(SELECT ${ROW_SECURITY_SCHEMA}.known(${literal}, ${textArray(known)}))`, tiers]
  return { expression: clauses.join("\n    AND "), known, key }
}

export const policyComment = (tableSql: string, name: string, hash: string): string =>
  `DO $xonava$ BEGIN EXECUTE format('COMMENT ON POLICY %I ON %s IS %L', ${quoteLiteral(name)}, ${quoteLiteral(tableSql)}, 'xonava:${hash}:' || ${ROW_SECURITY_SCHEMA}.policy_fingerprint(${quoteLiteral(tableSql)}::regclass, ${quoteLiteral(name)})); END $xonava$;`

/**
 * The SQL that turns row security on for every declared table. `policies` is every policy the application can resolve for those modules,
 * for every tenant: only their distinct templates are written, so who a policy applies to can change without regenerating.
 */
export function generatePgRowSecurity(definition: PgRowSecurityDefinition, policies: readonly AbacPolicy[]): PgRowSecurityScript {
  assertRowSecurityDefinition(definition)
  const app = quoteIdentifier(definition.appRole)
  const maintenance = definition.maintenanceRole === undefined ? undefined : quoteIdentifier(definition.maintenanceRole)
  const statements: PgRowSecurityPolicyStatement[] = []
  const known = new Map<string, readonly string[]>()
  const tables: string[] = []
  for (const entry of definition.tables) {
    const { key, sql: tableSql } = tableNames(entry.table)
    const templates = templatesFor(entry, policies)
    const own: PgRowSecurityPolicyStatement[] = []
    const add = (name: string, command: PgRowSecurityCommand | "all", role: string, clause: string): void => {
      const statement = `CREATE POLICY ${name} ON ${tableSql} AS PERMISSIVE FOR ${command.toUpperCase()} TO ${role}\n  ${clause};`
      own.push({ table: key, tableSql, name, command, statement, hash: statementHash(statement) })
    }
    for (const command of ROW_SECURITY_COMMANDS) {
      const action = entry.actions[command]
      if (action === undefined) continue
      if (!entry.catalog.actions.includes(action)) throw new ConfigurationError(`Row security maps ${command} on "${key}" to action "${action}", which the module catalog does not list. Fix: use a catalog action.`)
      const scope = scopeExpression(entry, action, templates)
      known.set(scope.key, scope.known)
      const using = `USING (${scope.expression})`
      const check = `WITH CHECK (${scope.expression})`
      add(`xonava_${command}`, command, app, command === "insert" ? check : command === "update" ? `${using}\n  ${check}` : using)
    }
    if (maintenance !== undefined) add("xonava_maintenance", "all", maintenance, "USING (TRUE)\n  WITH CHECK (TRUE)")
    statements.push(...own)
    const schemaName = getTableConfig(entry.table).schema
    const schema = schemaName === undefined ? undefined : quoteIdentifier(schemaName)
    tables.push([
      `ALTER TABLE ${tableSql} ENABLE ROW LEVEL SECURITY;`,
      `ALTER TABLE ${tableSql} FORCE ROW LEVEL SECURITY;`,
      ...["select", "insert", "update", "delete", "maintenance"].map((name) => `DROP POLICY IF EXISTS xonava_${name} ON ${tableSql};`),
      ...(schema === undefined ? [] : [`GRANT USAGE ON SCHEMA ${schema} TO ${maintenance === undefined ? app : `${app}, ${maintenance}`};`]),
      `REVOKE ALL ON ${tableSql} FROM PUBLIC, ${app};`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${tableSql} TO ${maintenance === undefined ? app : `${app}, ${maintenance}`};`,
      ...own.flatMap((policy) => [policy.statement, policyComment(tableSql, policy.name, policy.hash)]),
    ].join("\n"))
  }
  const functions = ROW_SECURITY_FUNCTIONS.map((fn) => ({ name: fn.name, signature: `${ROW_SECURITY_SCHEMA}.${fn.name}(${fn.argumentTypes})`, hash: statementHash(fn.statement), statement: fn.statement }))
  const rows = [...known].flatMap(([key, hashes]) => hashes.map((hash) => `(${quoteLiteral(key)}, '${hash}')`))
  const schema = ROW_SECURITY_SCHEMA
  const script = [
    "-- Generated by `xonava rls sql`. Do not edit; regenerate and apply again. Run as the owner of the tables. Holds no secret.",
    "BEGIN;",
    "SET LOCAL standard_conforming_strings = on;",
    `CREATE SCHEMA IF NOT EXISTS ${schema};`,
    `REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC;`,
    `CREATE TABLE IF NOT EXISTS ${schema}.signing_key (id boolean PRIMARY KEY DEFAULT TRUE CHECK (id), inner_key bytea NOT NULL, outer_key bytea NOT NULL);`,
    `CREATE TABLE IF NOT EXISTS ${schema}.known_policy (policy_key text NOT NULL, fingerprint text NOT NULL, PRIMARY KEY (policy_key, fingerprint));`,
    `CREATE TABLE IF NOT EXISTS ${schema}.manifest (signature text PRIMARY KEY, statement_hash text NOT NULL, live_hash text NOT NULL);`,
    ...functions.map((fn) => fn.statement),
    `REVOKE ALL ON ${schema}.signing_key, ${schema}.known_policy, ${schema}.manifest FROM PUBLIC, ${app};`,
    `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${schema} FROM PUBLIC;`,
    `GRANT USAGE ON SCHEMA ${schema} TO ${maintenance === undefined ? app : `${app}, ${maintenance}`};`,
    `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${app};`,
    `GRANT SELECT ON ${schema}.known_policy, ${schema}.manifest TO ${app};`,
    `DELETE FROM ${schema}.known_policy;`,
    ...(rows.length === 0 ? [] : [`INSERT INTO ${schema}.known_policy (policy_key, fingerprint) VALUES\n  ${rows.join(",\n  ")};`]),
    `DELETE FROM ${schema}.manifest;`,
    ...functions.map((fn) => `INSERT INTO ${schema}.manifest (signature, statement_hash, live_hash) VALUES (${quoteLiteral(fn.signature)}, '${fn.hash}', ${schema}.function_fingerprint(${quoteLiteral(fn.signature)}::regprocedure));`),
    ...tables,
    "COMMIT;",
    "",
  ].join("\n")
  return { sql: script, policies: statements, functions: functions.map(({ name, signature, hash }) => ({ name, signature, hash })) }
}
