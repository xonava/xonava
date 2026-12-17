import { getTableColumns, getTableName, type AnyColumn, type InferSelectModel, type Table } from "drizzle-orm"
import { z } from "zod"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity, type CompiledEntityDefinition, type EntityDefinitionInput, type EntityValidationSchemaInputs } from "@xonava/core/entity"
import { assertEncodedDurableFields, type EntityDescriptor, type FieldDescriptor } from "@xonava/core/persistence"
import type { DurableCodecRegistry } from "@xonava/core/serialization"
import type { RegistrableEntity } from "./entityRegistration"

type FieldType = FieldDescriptor["type"]

/**
 * Drizzle column types (`column.columnType`) with one unambiguous framework field type. Anything else (bigint
 * mode `bigint`, string-mode timestamps, binary, network and geometric types, custom columns) has none: the caller
 * declares it in `entity.fields`. Integers and floats are `number`, as hand-written definitions declare them and
 * as a version field requires. A string column declared with `enum` values becomes an `enum` field.
 */
const COLUMN_FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  PgText: "string", PgVarchar: "string", PgChar: "string", PgEnumColumn: "string",
  MySqlText: "string", MySqlVarChar: "string", MySqlChar: "string", MySqlEnumColumn: "string",
  SQLiteText: "string",
  PgUUID: "uuid",
  PgInteger: "number", PgSmallInt: "number", PgSerial: "number", PgSmallSerial: "number", PgBigInt53: "number", PgBigSerial53: "number",
  PgReal: "number", PgDoublePrecision: "number", PgNumericNumber: "number",
  MySqlInt: "number", MySqlTinyInt: "number", MySqlSmallInt: "number", MySqlMediumInt: "number", MySqlBigInt53: "number", MySqlSerial: "number",
  MySqlFloat: "number", MySqlDouble: "number", MySqlReal: "number", MySqlDecimalNumber: "number",
  SQLiteInteger: "number", SQLiteReal: "number", SQLiteNumericNumber: "number",
  PgBoolean: "boolean", MySqlBoolean: "boolean", SQLiteBoolean: "boolean",
  PgTimestamp: "datetime", MySqlTimestamp: "datetime", MySqlDateTime: "datetime", SQLiteTimestamp: "datetime",
  PgDate: "date", PgDateString: "date", MySqlDate: "date", MySqlDateString: "date",
  PgJson: "json", PgJsonb: "json", PgArray: "json", MySqlJson: "json", SQLiteTextJson: "json", SQLiteBlobJson: "json",
  PgNumeric: "decimal", MySqlDecimal: "decimal",
}

/** Number columns that hold only integers; their default schema rejects fractions the database would refuse or round. */
const INTEGER_COLUMN_TYPES: ReadonlySet<string> = new Set([
  "PgInteger", "PgSmallInt", "PgSerial", "PgSmallSerial", "PgBigInt53", "PgBigSerial53",
  "MySqlInt", "MySqlTinyInt", "MySqlSmallInt", "MySqlMediumInt", "MySqlBigInt53", "MySqlSerial",
  "SQLiteInteger",
])

/** Field types that have a default validation schema; a writable field of any other type requires `validation`. */
const DEFAULT_FIELD_SCHEMAS: Readonly<Partial<Record<FieldType, (field: FieldDescriptor) => z.ZodType>>> = {
  string: () => z.string(),
  uuid: () => z.uuid(),
  number: () => z.number(),
  integer: () => z.int(),
  boolean: () => z.boolean(),
  json: () => z.json(),
  enum: (field) => z.enum(field.enumValues as readonly [string, ...string[]]),
}

/** Column-level fields of the entity descriptor; the persisted shape (`fields`) is read from the table. */
export interface DrizzleEntityDescriptorOptions<TRow> extends Omit<EntityDescriptor<TRow>, "fields" | "primaryKey" | "tenantField" | "versionField"> {
  /** Defaults to the one column marked `.primaryKey()`. */
  primaryKey?: keyof TRow & string
  /** Defaults to `tenantId` when the entity scope is `tenant` and the table has that column. */
  tenantField?: keyof TRow & string
  /** Defaults to `version` when the table has that column and `optimisticConcurrency.versionField` is not set; `false` opts out. */
  versionField?: (keyof TRow & string) | false
  /** Replaces the derived descriptor of these columns, as given. Required for a column whose type has no framework field type. */
  fields?: Partial<Record<keyof TRow & string, FieldDescriptor>>
}

/** Everything `defineEntity` accepts, with the entity descriptor read from the table. */
export type DefineDrizzleEntityOptions<
  TRow,
  TCreateBody = Partial<TRow>,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
> = Omit<EntityDefinitionInput<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>, "entity"> & {
  entity: DrizzleEntityDescriptorOptions<TRow>
}

/** A registry `register` method: the PostgreSQL, MySQL and D1 Drizzle registries all have this shape. */
export interface DrizzleEntityRegistryLike<TTable> {
  register<T>(input: RegistrableEntity<T>, table: TTable, columnMap: Record<string, AnyColumn>, namespace?: string): unknown
}

/** A compiled entity together with the table and column map its Drizzle registry entry needs. */
export interface DrizzleEntity<
  TTable extends Table,
  TCreateBody = Partial<InferSelectModel<TTable>>,
  TUpdateBody = Partial<InferSelectModel<TTable>>,
  TListRow = InferSelectModel<TTable>,
  TDetailRow = InferSelectModel<TTable>,
  TIdParams = unknown,
  TListQuery = unknown,
> {
  /** Exactly what `defineEntity` returns for the derived input. */
  readonly definition: CompiledEntityDefinition<InferSelectModel<TTable>, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>
  readonly table: TTable
  /** Property key to column, for every column of the table. */
  readonly columnMap: Readonly<Record<keyof InferSelectModel<TTable> & string, AnyColumn>>
}

function deriveField(table: Table, key: string, column: AnyColumn): FieldDescriptor {
  const type = COLUMN_FIELD_TYPES[column.columnType]
  if (type === undefined) {
    throw new ConfigurationError(`Column "${key}" of table "${getTableName(table)}" has Drizzle column type "${column.columnType}", which maps to no field type. Fix: declare the field in entity.fields.`)
  }
  const nullable = column.notNull ? {} : { nullable: true }
  // Only string columns carry enum values.
  if (column.enumValues !== undefined) return { type: "enum", enumValues: [...column.enumValues], ...nullable }
  if (type === "decimal") {
    const { precision, scale } = column as AnyColumn & { precision?: number; scale?: number }
    return { type, precision: precision as number, scale: scale ?? 0, ...nullable }
  }
  return { type, ...nullable }
}

function derivePrimaryKey(table: Table, columns: Record<string, AnyColumn>): string {
  const primary = Object.keys(columns).filter((key) => columns[key]!.primary)
  if (primary.length !== 1) {
    throw new ConfigurationError(`Table "${getTableName(table)}" has ${primary.length} primary key columns, so the entity has no single id. Fix: mark exactly one column with .primaryKey() or set entity.primaryKey.`)
  }
  return primary[0]!
}

/**
 * Default create and update bodies: strict objects of the writable columns. Not writable: the primary key (the
 * framework assigns it), the tenant, entity-scope and version fields, immutable and soft-delete fields (the
 * framework refuses or manages them), generated and identity columns, and date or datetime columns with a default
 * (timestamps the database or Drizzle fills). A nullable column or one with a default is optional on create; update is partial.
 */
function defaultValidation(
  entityName: string,
  fields: Readonly<Record<string, FieldDescriptor>>,
  columns: Record<string, AnyColumn>,
  managed: (key: string) => boolean,
  durableCodecs: DurableCodecRegistry | undefined,
): EntityValidationSchemaInputs<unknown, unknown, unknown, unknown> {
  const shape: Record<string, z.ZodType> = {}
  for (const [key, field] of Object.entries(fields)) {
    const column = columns[key]!
    if (managed(key) || column.generated !== undefined || column.generatedIdentity !== undefined || (column.hasDefault && (field.type === "date" || field.type === "datetime"))) continue
    // A codec field's body value is its encoded form: any JSON value the codec accepts in canonical form.
    const build = field.type === "custom"
      ? () => z.json().refine((value) => {
          try { assertEncodedDurableFields({ name: entityName, fields: { [key]: field }, ...(durableCodecs !== undefined ? { durableCodecs } : {}) }, { [key]: value }); return true } catch { return false }
        }, { message: "Invalid encoded value" })
      : DEFAULT_FIELD_SCHEMAS[field.type === "number" && INTEGER_COLUMN_TYPES.has(column.columnType) ? "integer" : field.type]
    if (build === undefined) {
      throw new ConfigurationError(`Entity "${entityName}" has no default validation schema for field "${key}" of type "${field.type}", so its input cannot be validated. Fix: pass validation for the entity.`)
    }
    const schema = field.nullable ? build(field).nullable() : build(field)
    shape[key] = field.nullable || column.hasDefault ? schema.optional() : schema
  }
  const createBody = z.strictObject(shape)
  return { createBody, updateBody: createBody.partial() }
}

/**
 * Declares an entity once, from its Drizzle table: reads the columns and calls `defineEntity` with the derived
 * descriptor, so the result is exactly what `defineEntity` returns for that input and passes the same validation.
 * Options other than `entity` and `registry` pass through to `defineEntity` unchanged. With `registry`, the entity
 * is also registered there, under `entity.namespace`.
 */
export function defineDrizzleEntityFromTable<
  TTable extends Table,
  TCreateBody,
  TUpdateBody,
  TListRow,
  TDetailRow,
  TIdParams,
  TListQuery,
>(
  table: TTable,
  options: DefineDrizzleEntityOptions<InferSelectModel<TTable>, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> & { registry?: DrizzleEntityRegistryLike<TTable> },
): DrizzleEntity<TTable, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> {
  type TRow = InferSelectModel<TTable>
  const { registry, entity: entityOptions, ...input } = options
  const { fields: overrides = {}, primaryKey, tenantField, versionField, ...descriptor } = entityOptions
  const columns: Record<string, AnyColumn> = { ...getTableColumns(table) }
  for (const key of Object.keys(overrides)) {
    if (!Object.hasOwn(columns, key)) throw new ConfigurationError(`Entity "${descriptor.name}" declares field "${key}", which is not a column of table "${getTableName(table)}". Fix: declare only fields that are columns of the table, or remove the override.`)
  }
  const fields = Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, (overrides as Record<string, FieldDescriptor>)[key] ?? deriveField(table, key, column)]))
  const tenant = tenantField ?? (input.entityScope.kind === "tenant" && Object.hasOwn(columns, "tenantId") ? "tenantId" : undefined)
  const version = versionField === false ? undefined : versionField ?? (input.optimisticConcurrency?.versionField === undefined && Object.hasOwn(columns, "version") ? "version" : undefined)
  const entity = {
    ...descriptor,
    primaryKey: primaryKey ?? derivePrimaryKey(table, columns),
    ...(tenant !== undefined ? { tenantField: tenant } : {}),
    ...(version !== undefined ? { versionField: version } : {}),
    fields,
  } as EntityDescriptor<TRow>
  const managed = [
    entity.primaryKey, tenant, version, input.optimisticConcurrency?.versionField, entity.deletedAtField,
    // The partition field of a tenant or application scope; platform and system scopes have none.
    (input.entityScope as { readonly field?: string }).field,
    input.lifecycle?.kind === "soft-delete" ? input.lifecycle.deletedAtField : undefined,
  ]
  const validation = input.validation ?? defaultValidation(entity.name, fields, columns, (key) => managed.includes(key) || entity.immutableFields?.includes(key) === true, input.durableCodecs)
  const definition = defineEntity({ ...input, entity, validation } as EntityDefinitionInput<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>)
  const columnMap = Object.freeze(columns) as Readonly<Record<keyof TRow & string, AnyColumn>>
  registry?.register(definition, table, columnMap, entity.namespace)
  return Object.freeze({ definition, table, columnMap })
}
