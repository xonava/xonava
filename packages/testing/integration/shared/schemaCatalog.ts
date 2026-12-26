/**
 * Everything a database holds for the framework, read from the live catalog as plain data: tables, columns in order, types, defaults,
 * keys, constraints, indexes, triggers and routines. Two databases with equal catalogs behave the same; rows are not part of it.
 */
export type SchemaCatalog = Readonly<Record<string, unknown>>
type Row = Record<string, unknown>
export type CatalogQuery = (sql: string) => Promise<readonly Row[]>

const byName = (entries: Iterable<readonly [string, unknown]>): SchemaCatalog => Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

/** `schema` is replaced by `SCHEMA` in every definition, so databases that differ only in the schema's name compare equal. */
export async function readPgCatalog(query: CatalogQuery, schema: string): Promise<SchemaCatalog> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("unsafe schema name")
  const text = (value: unknown) => String(value).replaceAll(`${schema}.`, "SCHEMA.").replaceAll(`"${schema}"`, "SCHEMA")
  const oid = `'${schema}'::regnamespace`
  const relations = await query(`SELECT c.oid::text AS oid, c.relname AS name, c.relkind::text AS kind, c.relpersistence::text AS persistence, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reloptions::text AS options, obj_description(c.oid) AS comment, CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid) END AS view FROM pg_class c WHERE c.relnamespace = ${oid} AND c.relkind NOT IN ('i','I','t','c')`)
  const columns = await query(`SELECT a.attrelid::text AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS default_sql, a.attidentity::text AS identity, a.attgenerated::text AS generated, (SELECT collname FROM pg_collation WHERE oid = a.attcollation) AS collation FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE c.relnamespace = ${oid} AND c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`)
  const constraints = await query(`SELECT conrelid::text AS rel, conname AS name, pg_get_constraintdef(oid) AS def, convalidated AS valid FROM pg_constraint WHERE connamespace = ${oid} ORDER BY conname`)
  const indexes = await query(`SELECT i.indrelid::text AS rel, pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid, i.indisprimary AS pk FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relnamespace = ${oid} ORDER BY c.relname`)
  const triggers = await query(`SELECT t.tgrelid::text AS rel, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = ${oid} AND NOT t.tgisinternal ORDER BY t.tgname`)
  const policies = await query(`SELECT polrelid::text AS rel, polname AS name FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = ${oid} ORDER BY polname`)
  const routines = await query(`SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.pronamespace = ${oid} AND p.prokind <> 'a'`)
  const types = await query(`SELECT typname AS name, typtype::text AS kind FROM pg_type WHERE typnamespace = ${oid} AND typtype IN ('e','d')`)
  const of = (rows: readonly Row[], rel: unknown) => rows.filter((row) => row.rel === rel)
  return byName([
    ...relations.map((r) => [`${String(r.kind)} ${String(r.name)}`, {
      persistence: r.persistence, rowSecurity: [r.rls, r.force_rls], options: r.options, comment: r.comment, view: r.view === null ? null : text(r.view),
      columns: of(columns, r.oid).map((c) => [c.name, c.type, c.not_null === true ? "not null" : "null", c.default_sql === null ? null : text(c.default_sql), c.identity, c.generated, c.collation].join(" | ")),
      constraints: of(constraints, r.oid).map((c) => `${String(c.name)}: ${text(c.def)}${c.valid === true ? "" : " NOT VALID"}`),
      indexes: of(indexes, r.oid).map((i) => `${text(i.def)}${i.valid === true ? "" : " INVALID"}`),
      triggers: of(triggers, r.oid).map((t) => text(t.def)), policies: of(policies, r.oid).map((p) => p.name),
    }] as const),
    ...routines.map((r) => [`routine ${text(r.name)}`, text(r.def)] as const),
    ...types.map((t) => [`type ${String(t.name)}`, t.kind] as const),
  ])
}

/** The connection's current database. `SHOW CREATE` prints every column, key, check, character set and engine. */
export async function readMySqlCatalog(query: CatalogQuery): Promise<SchemaCatalog> {
  const entries: [string, unknown][] = []
  for (const { name, kind } of (await query("SELECT TABLE_NAME AS name, TABLE_TYPE AS kind FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()")) as { name: string; kind: string }[]) {
    const [row] = await query(`SHOW CREATE TABLE \`${name}\``)
    const sql = String(row![kind === "VIEW" ? "Create View" : "Create Table"]).replace(/ AUTO_INCREMENT=\d+/, "")
    const lines = sql.split("\n").map((line) => line.trim().replace(/,$/, ""))
    // Keys and checks print in creation order, which says nothing about the table; columns keep theirs.
    const sorted = lines.filter((line) => /^(UNIQUE KEY|KEY|CONSTRAINT|FULLTEXT)/.test(line)).sort()
    entries.push([`${kind} ${name}`, { lines: lines.filter((line) => !sorted.includes(line)), keys: sorted }])
  }
  for (const [type, table, column] of [["trigger", "TRIGGERS", "TRIGGER"], ["routine", "ROUTINES", "ROUTINE"], ["event", "EVENTS", "EVENT"]] as const) {
    for (const row of await query(`SELECT ${column}_NAME AS name FROM information_schema.${table} WHERE ${column}_SCHEMA = DATABASE()`)) entries.push([`${type} ${String(row.name)}`, true])
  }
  return byName(entries)
}

/** The parenthesised text after each CHECK of a CREATE TABLE statement, with its name when it has one. */
function checksOf(sql: string): string[] {
  return [...sql.matchAll(/(?:CONSTRAINT\s+(\w+)\s+)?CHECK\s*\(/gi)].map((match) => {
    let depth = 1
    let end = match.index + match[0].length
    const start = end
    for (; depth > 0 && end < sql.length; end += 1) depth += sql[end] === "(" ? 1 : sql[end] === ")" ? -1 : 0
    return `${match[1] ?? ""}: ${sql.slice(start, end - 1).replace(/\s+/g, " ").trim()}`
  }).sort()
}

/** D1 and libSQL. A column added by ALTER TABLE leaves other text in `sqlite_master`, so tables are compared by what the pragmas report. */
export async function readSqliteCatalog(query: CatalogQuery, ignored: (name: string) => boolean = () => false): Promise<SchemaCatalog> {
  const entries: [string, unknown][] = []
  const flat = (value: unknown) => String(value).replace(/\s+/g, " ").replace(/IF NOT EXISTS /i, "").trim()
  const master = (await query("SELECT type, name, tbl_name, sql FROM sqlite_master")).filter((row) => !/^(sqlite_|_cf_)/.test(String(row.name)) && !ignored(String(row.tbl_name)))
  for (const row of master) {
    const name = String(row.name)
    if (row.type !== "table") { entries.push([`${String(row.type)} ${name}`, row.sql === null ? null : flat(row.sql)]); continue }
    const indexes: unknown[] = []
    for (const index of await query(`PRAGMA index_list("${name}")`)) {
      const parts = (await query(`PRAGMA index_xinfo("${String(index.name)}")`)).filter((part) => part.key === 1)
      indexes.push([index.origin === "c" ? index.name : "(automatic)", index.unique, index.origin, index.partial, parts.map((part) => [part.name, part.desc, part.coll].join(" "))])
    }
    const sql = String(row.sql)
    entries.push([`table ${name}`, {
      columns: (await query(`PRAGMA table_xinfo("${name}")`)).map((c) => [c.name, String(c.type).toUpperCase(), c.notnull === 1 ? "not null" : "null", c.dflt_value === null ? null : String(c.dflt_value), `pk${String(c.pk)}`, `hidden${String(c.hidden)}`].join(" | ")),
      foreignKeys: (await query(`PRAGMA foreign_key_list("${name}")`)).map((f) => [f.table, f.from, f.to, f.on_update, f.on_delete].join(" ")),
      checks: checksOf(sql), autoincrement: /\bAUTOINCREMENT\b/i.test(sql), withoutRowid: /\bWITHOUT\s+ROWID\b/i.test(sql), strict: /\)\s*STRICT\b/i.test(sql),
      indexes: indexes.map((index) => JSON.stringify(index)).sort(),
    }])
  }
  return byName(entries)
}
