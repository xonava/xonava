import { UsageError } from "../args"

export const STARTER_DATABASES = ["pg", "mysql", "d1"] as const
export type StarterDatabase = (typeof STARTER_DATABASES)[number]

export const FIELD_TYPES = ["string", "integer", "boolean"] as const
export type FieldType = (typeof FIELD_TYPES)[number]

export interface FieldSpec {
  /** The camelCase property name in TypeScript. */
  readonly name: string
  /** The snake_case column name in the table. */
  readonly column: string
  readonly type: FieldType
}

/** Columns every generated entity has: the framework's identity, tenant, owner and optimistic-concurrency version. */
export const SYSTEM_FIELDS = ["id", "tenantId", "ownerId", "version"] as const

/**
 * Words a SQL dialect reserves for PostgreSQL, MySQL and SQLite, or that the framework's own tables use. A name that is one of them
 * would break the unquoted DDL the migrations hold, so it is refused. The list errs on the side of more words.
 */
const SQL_RESERVED = new Set(`
  add all alter analyze and any array as asc attach authorization before begin between both by cascade case cast check collate
  column commit constraint create cross current current_date current_time current_timestamp database default deferrable delete desc
  distinct do drop else end escape except exists explain false fetch for foreign from full grant group having if ignore ilike in index
  inner insert intersect interval into is join key lateral leading left like limit lock match natural no not null of offset on or
  order outer over partition primary references release rename replace restrict returning revoke right rollback row rows schema
  select sequence session set some table then to trailing transaction trigger true union unique update use user using values view
  when where window with write integer int text varchar char boolean bool float double real decimal numeric blob date time timestamp
  json year month day hour minute second key range data type mode role system function procedure cursor index condition option
  plan scope public tables columns rowid
`.split(/\s+/).filter(Boolean))

const TS_RESERVED = new Set(`
  break case catch class const continue debugger default delete do else enum export extends false finally for function if import in
  instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface
  package private protected public await arguments eval undefined
`.split(/\s+/).filter(Boolean))

const ENTITY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/
const FIELD_PATTERN = /^[a-z][A-Za-z0-9]{0,39}$/
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,213}$/

/** Turns a camelCase field name into its snake_case column name. */
export function columnName(field: string): string {
  return field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

/** A table and entity name: lowercase letters, digits and underscores, starting with a letter; not an SQL word and not a framework table. */
export function validateEntityName(name: string): string {
  if (!ENTITY_PATTERN.test(name)) throw new UsageError(`The entity name "${name}" is not valid. Fix: use lowercase letters, digits and underscores, starting with a letter, up to 40 characters, such as "projects".`)
  if (SQL_RESERVED.has(name)) throw new UsageError(`The entity name "${name}" is an SQL word, so its table would not be valid DDL. Fix: pick another name, such as "${name}_items".`)
  if (name.startsWith("xonava")) throw new UsageError(`The entity name "${name}" starts with "xonava", the prefix of the framework's own tables. Fix: pick another name.`)
  return name
}

/** A project name for package.json: a lowercase npm-style name, from the directory it is created in. */
export function validateProjectName(name: string): string {
  if (!PROJECT_PATTERN.test(name)) throw new UsageError(`The project name "${name}" is not a valid package name. Fix: name the directory with lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit.`)
  return name
}

/** One `name:type` field. The type is one of FIELD_TYPES; the name is camelCase, not a system field, and its column is a valid SQL column. */
export function parseFieldSpec(text: string, taken: ReadonlySet<string>): FieldSpec {
  const separator = text.indexOf(":")
  if (separator < 0) throw new UsageError(`The field "${text}" has no type. Fix: write it as name:type, such as ${text}:string.`)
  const name = text.slice(0, separator)
  const type = text.slice(separator + 1)
  if (!FIELD_PATTERN.test(name)) throw new UsageError(`The field "${text}" has an invalid name. Fix: write it as name:type with a camelCase name (letters and digits, starting lowercase), such as title:string.`)
  if (!(FIELD_TYPES as readonly string[]).includes(type)) throw new UsageError(`The field "${text}" has the type "${type}", which is not supported. Fix: use one of ${FIELD_TYPES.join(", ")}.`)
  if ((SYSTEM_FIELDS as readonly string[]).includes(name)) throw new UsageError(`The field "${name}" is one the framework adds to every entity (${SYSTEM_FIELDS.join(", ")}). Fix: remove it.`)
  if (TS_RESERVED.has(name)) throw new UsageError(`The field "${name}" is a TypeScript reserved word. Fix: pick another name.`)
  if (taken.has(name)) throw new UsageError(`The field "${name}" is given twice. Fix: list each field once.`)
  const column = columnName(name)
  if (SQL_RESERVED.has(column)) throw new UsageError(`The field "${name}" would be the SQL word column "${column}". Fix: pick another name.`)
  return { name, column, type: type as FieldType }
}

/** Parses every `--field` value, refusing duplicates and an empty list: an entity needs at least one field of its own. */
export function parseFieldSpecs(values: readonly string[]): FieldSpec[] {
  if (values.length === 0) throw new UsageError("generate entity needs at least one field. Fix: pass --field name:type, such as --field title:string.")
  const taken = new Set<string>()
  const fields: FieldSpec[] = []
  const columns = new Set<string>()
  for (const value of values) {
    const field = parseFieldSpec(value, taken)
    if (columns.has(field.column)) throw new UsageError(`The fields share the column "${field.column}". Fix: rename one of them.`)
    taken.add(field.name)
    columns.add(field.column)
    fields.push(field)
  }
  return fields
}

/** The names a generated entity's identifiers and file names are built from, validated once. */
export const isStarterDatabase = (value: string): value is StarterDatabase => (STARTER_DATABASES as readonly string[]).includes(value)
