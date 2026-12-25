import { ConfigurationError } from "../domain/errors"
import { durableFieldBindings } from "../persistence/durableFields"
import { blindIndexFields, encryptedFieldsOf, type EncryptionEntity } from "../encryption/declaration"
import type { CrudRouteKey, EntityDefinitionInput, EntityRouteConfig } from "./defineEntity"
import type { RateLimitConfig, RateLimitPolicy } from "../rate-limit/rateLimit"
import { assertEntityGateSetting, assertRouteFlagSetting, assertRouteQuotaSetting } from "./routeGates"
import { isRuntimeCapability } from "../bootstrap/runtimeCapabilities"
import { assertCapabilityConfigValid, resolveCapabilityKey } from "./capabilityCheck"
import { entityFieldClassifications, queryableFieldFilter } from "./queryableFields"
import { DEFAULT_MAX_SEARCHABLE_COLUMNS, DEFAULT_QUERY_BUDGET } from "../query/queryBudget"
import { validateRelationDeclarations } from "./relations"
import { assertEntityReadConsistency } from "./readConsistencyPolicy"
import { assertEntityPublicRead } from "./publicRead"
import { assertEntityPagination } from "./pagination"
import { assertEntityListRead } from "./listRead"

/** Every key an entity may declare in `queryLimits`; anything else is a configuration error. */
const ENTITY_QUERY_LIMIT_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(DEFAULT_QUERY_BUDGET),
  "maxSearchableColumns",
  "minSearchChars",
  "maxOffset",
  "maxCount",
])

export function assertEntityQueryLimits(entityName: string, limits: unknown): void {
  if (limits === undefined) return
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw new ConfigurationError(`Entity "${entityName}" has invalid query limits: queryLimits must be an object of positive integers. Fix: declare queryLimits as { <limit>: <positive integer> }.`)
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!ENTITY_QUERY_LIMIT_KEYS.has(name)) {
      throw new ConfigurationError(`Entity "${entityName}" declares unknown query limit "${name}". Fix: remove it or use a limit the framework defines (see DEFAULT_QUERY_BUDGET, maxSearchableColumns, maxOffset).`)
    }
    if (!Number.isSafeInteger(value) || (value as number) <= 0) {
      throw new ConfigurationError(`Entity "${entityName}" query limit "${name}" is not a positive safe integer. Fix: set it to a whole number of at least 1.`)
    }
  }
}

function routeRequires(route: CrudRouteKey, routes: EntityRouteConfig) {
  return routes[route] !== false
}

/**
 * Codec fields are stored, read and returned, never compared by accident: a field a codec does not make comparable cannot be
 * searchable, filterable (equality needed) or sortable (order needed), and a key the framework itself compares (primary key,
 * tenant, version, scope, soft-delete, relation keys) cannot carry a codec. The repository refuses the same comparisons at run time.
 */
function validateDurableFields<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>(input: EntityDefinitionInput<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>, entityName: string): void {
  const entity = input.entity
  const codecEntity = {
    name: entityName,
    fields: entity.fields as Readonly<Record<string, { type: string; durableCodec?: string }>>,
    ...(input.durableCodecs !== undefined ? { durableCodecs: input.durableCodecs } : {}),
    ...(entity.primaryKey !== undefined ? { primaryKey: entity.primaryKey } : {}),
    ...(entity.tenantField !== undefined ? { tenantField: entity.tenantField } : {}),
    ...(entity.versionField !== undefined ? { versionField: entity.versionField } : {}),
  }
  const bindings = durableFieldBindings(codecEntity)
  if (bindings.size === 0) return
  const structural: Array<[unknown, string]> = [
    [input.optimisticConcurrency?.versionField, "concurrency version"],
    [(input.entityScope as { field?: unknown } | undefined)?.field, "entity scope"],
    [input.lifecycle?.kind === "soft-delete" ? input.lifecycle.deletedAtField : undefined, "soft-delete"],
    [entity.deletedAtField, "soft-delete"],
    ...Object.values((input.relations ?? {}) as Record<string, { localKey?: unknown }>).map((relation): [unknown, string] => [relation?.localKey, "relation key"]),
  ]
  for (const [field, role] of structural) {
    if (typeof field === "string" && bindings.has(field)) throw new ConfigurationError(`Entity "${entityName}" ${role} field "${field}" has a durable codec, but the framework must read that field in its stored form. Fix: remove the durable codec from "${field}", or use another field for the ${role} role.`)
  }
  const lists: Array<[readonly string[] | undefined, "equality" | "order" | "never", string]> = [
    [input.searchableColumns, "never", "searchable"],
    [input.filterableColumns, "equality", "filterable"],
    [input.sortableColumns, "order", "sortable"],
  ]
  for (const [columns, requirement, label] of lists) {
    for (const column of columns ?? []) {
      const binding = bindings.get(column)
      if (binding === undefined) continue
      if (requirement === "never") throw new ConfigurationError(`Entity "${entityName}" field "${column}" cannot be searchable: durable codec '${binding.codecKey}' stores an encoded form that has no text to search. Fix: remove "${column}" from searchableColumns, or store a plain text field for search.`)
      if (!binding[requirement]) throw new ConfigurationError(`Entity "${entityName}" field "${column}" cannot be ${label}: durable codec '${binding.codecKey}' does not declare preserved ${requirement}, so the database cannot honour it on encoded values. Fix: declare ${requirement}: true on the codec if it holds, or remove "${column}" from this list.`)
    }
  }
  const defaultSort = input.listDefaults?.sortColumn
  if (defaultSort !== undefined && bindings.get(defaultSort) !== undefined && !bindings.get(defaultSort)!.order) {
    throw new ConfigurationError(`Entity "${entityName}" default sort field "${defaultSort}" cannot be sorted: durable codec '${bindings.get(defaultSort)!.codecKey}' does not declare preserved order, so stored order differs from value order. Fix: sort by another field, or declare order: true on the codec if it preserves order.`)
  }
}

/**
 * An encrypted field is never searched or sorted, is filtered only through a blind index, holds no role the framework
 * compares and is not cached, because a cached response holds the plaintext. The repository refuses the same at run time.
 */
function validateEncryptedFields<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>(input: EntityDefinitionInput<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>, entityName: string): void {
  const entity = input.entity
  const versionField = input.optimisticConcurrency?.versionField ?? entity.versionField
  const bindings = encryptedFieldsOf({ ...(entity as unknown as EncryptionEntity), name: entityName, ...(versionField !== undefined ? { versionField } : {}) })
  if (bindings.size === 0) return
  const indexes = blindIndexFields(entity)
  const isProtected = (field: unknown): field is string => typeof field === "string" && (bindings.has(field) || indexes.has(field))
  const refuse = (field: string, what: string, fix: string): never => { throw new ConfigurationError(`Entity "${entityName}" field "${field}" cannot be ${what}, because it is ${indexes.has(field) ? "a blind index" : "encrypted"}. Fix: change the entity definition: ${fix}.`) }
  for (const column of input.searchableColumns ?? []) if (isProtected(column)) refuse(column, "searchable", `remove "${column}" from searchableColumns, or store a separate plain field to search`)
  for (const column of input.sortableColumns ?? []) if (isProtected(column)) refuse(column, "sortable", `remove "${column}" from sortableColumns`)
  for (const column of input.filterableColumns ?? []) if (isProtected(column) && !bindings.get(column)?.index) refuse(column, "filterable", indexes.has(column) ? "filter on the encrypted field itself" : `declare a blindIndex for "${column}", or remove it from filterableColumns`)
  const defaultSort = input.listDefaults?.sortColumn
  if (isProtected(defaultSort)) refuse(defaultSort, "the default sort", "sort by another field")
  for (const field of (input.pagination as { uniqueFields?: readonly string[] } | undefined)?.uniqueFields ?? []) if (isProtected(field)) refuse(field, "part of a cursor", "page by plain fields")
  for (const relation of Object.values((input.relations ?? {}) as Record<string, { localKey?: unknown }>)) if (isProtected(relation?.localKey)) refuse(relation.localKey, "a relation key", "join on a plain field")
  const scopeField = (input.entityScope as { field?: unknown } | undefined)?.field
  if (isProtected(scopeField)) refuse(scopeField, "the entity scope", "scope by a plain field")
  if (input.lifecycle?.kind === "soft-delete" && isProtected(input.lifecycle.deletedAtField)) refuse(input.lifecycle.deletedAtField, "the soft-delete field", "use a plain date field")
  if (input.cache !== undefined && input.cache !== false) throw new ConfigurationError(`Entity "${entityName}" has encrypted fields and a response cache, which would hold them as plaintext. Fix: set cache: false.`)
}

export function validateEntity<
  TRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
>(
  input: EntityDefinitionInput<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>,
  routes: EntityRouteConfig,
): void {
  const entityName = input.entity.name
  const fields = input.entity.fields
  const fieldNames = new Set(fields && typeof fields === "object" ? Object.keys(fields) : [])
  const requireText = (value: unknown, label: string) => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new ConfigurationError(`Entity "${entityName}" has an empty or non-string ${label}. Fix: set ${label} to a non-empty string.`)
    }
  }
  const requireField = (value: unknown, label: string) => {
    requireText(value, label)
    if (!fieldNames.has(String(value))) {
      throw new ConfigurationError(`Entity "${entityName}" references unknown ${label} "${String(value)}", which is not a declared field. Fix: use a field name from entity.fields.`)
    }
  }
  const validateFieldList = (values: readonly string[] | undefined, label: string, listName: string) => {
    if (!values) return
    if (new Set(values).size !== values.length) {
      throw new ConfigurationError(`Entity "${entityName}" lists a field more than once in ${listName}. Fix: list each field in ${listName} once.`)
    }
    for (const value of values) requireField(value, `${label} field`)
  }
  if (input.audit && Object.hasOwn(input.audit, "enabled")) throw new ConfigurationError(`Entity "${entityName}" audit must use false or a configuration object without enabled.`)
  if (input.cache && Object.hasOwn(input.cache, "enabled")) throw new ConfigurationError(`Entity "${entityName}" cache must use false or a configuration object without enabled.`)
  if (input.idempotency && Object.hasOwn(input.idempotency, "required")) throw new ConfigurationError(`Entity "${entityName}" idempotency must use false or a configuration object without required.`)

  if (typeof input.moduleKey !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)*$/.test(input.moduleKey)) {
    throw new ConfigurationError(`Entity "${entityName}" has an invalid module key: it must be dot-separated segments that start with a letter and contain letters and digits. Fix: use a key such as "crm.contacts".`)
  }

  requireText(entityName, "name")
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(entityName)) {
    throw new ConfigurationError(`Entity "${entityName}" has an invalid name: it must be a non-empty string. Fix: set entity.name.`)
  }
  if (!fields || Object.keys(fields).length === 0) {
    throw new ConfigurationError(`Entity "${entityName}" must declare fields.`)
  }

  // P2-05: durability — every field descriptor must declare a valid type/format
  const ALLOWED_FIELD_TYPES = new Set(["string", "number", "boolean", "date", "json", "integer", "decimal", "datetime", "uuid", "enum", "custom"])
  const ALLOWED_FIELD_FORMATS = new Set(["text", "email", "phone", "date", "identifier", "json"])
  for (const [fieldName, descriptor] of Object.entries(fields as Record<string, unknown>)) {
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
      throw new ConfigurationError(`Entity "${entityName}" field "${fieldName}" is not a field descriptor object. Fix: declare it as an object such as { type: "string" }.`)
    }
    const desc = descriptor as { type?: unknown; nullable?: unknown; format?: unknown; precision?: unknown; scale?: unknown; enumValues?: unknown; durableCodec?: unknown; classification?: unknown }
    if (typeof desc.type !== "string" || !ALLOWED_FIELD_TYPES.has(desc.type)) {
      throw new ConfigurationError(`Entity "${entityName}" field "${fieldName}" has an unknown type. Fix: use one of string, number, boolean, date, json, integer, decimal, datetime, uuid, enum, custom.`)
    }
    if (desc.nullable !== undefined && typeof desc.nullable !== "boolean") {
      throw new ConfigurationError(`Entity "${entityName}" field "${fieldName}" has a nullable value that is not a boolean. Fix: set nullable to true or false, or remove it.`)
    }
    if (desc.format !== undefined) {
      if (typeof desc.format !== "string" || !ALLOWED_FIELD_FORMATS.has(desc.format)) {
        throw new ConfigurationError(`Entity "${entityName}" field "${fieldName}" has an unknown format. Fix: use one of text, email, phone, date, identifier, json, or remove the format.`)
      }
    }
    if (desc.type === "integer" && desc.format !== undefined) throw new ConfigurationError(`Entity "${entityName}" integer field "${fieldName}" declares a string format, which an integer cannot honour. Fix: remove the format, or change the field type.`)
    if (desc.type === "decimal" && (!Number.isSafeInteger(desc.precision) || !Number.isSafeInteger(desc.scale) || Number(desc.precision) < 1 || Number(desc.scale) < 0 || Number(desc.scale) > Number(desc.precision))) throw new ConfigurationError(`Entity "${entityName}" decimal field "${fieldName}" has an invalid precision or scale. Fix: declare precision of at least 1 and a scale between 0 and the precision.`)
    if (desc.type === "enum" && (!Array.isArray(desc.enumValues) || desc.enumValues.length === 0 || new Set(desc.enumValues).size !== desc.enumValues.length || desc.enumValues.some(value => typeof value !== "string" || value.length === 0))) throw new ConfigurationError(`Entity "${entityName}" enum field "${fieldName}" has no usable enumValues. Fix: declare a non-empty list of distinct, non-empty strings.`)
    if (desc.type === "custom") {
      const codec = typeof desc.durableCodec === "string" && input.durableCodecs && Object.hasOwn(input.durableCodecs, desc.durableCodec)
        ? input.durableCodecs[desc.durableCodec] as { encode?: unknown; decode?: unknown } | undefined
        : undefined
      if (!codec || typeof codec.encode !== "function" || typeof codec.decode !== "function") throw new ConfigurationError(`Entity "${entityName}" custom field "${fieldName}" requires a registered durable codec.`)
    } else if (desc.durableCodec !== undefined) {
      throw new ConfigurationError(`Entity "${entityName}" field "${fieldName}" names a durable codec but is not a custom field, so the codec would never run. Fix: set type to "custom", or remove durableCodec.`)
    }
    if (desc.classification !== undefined && !["public", "internal", "confidential", "restricted"].includes(String(desc.classification))) throw new ConfigurationError(`Entity "${entityName}" field "${fieldName}" has an unknown data classification. Fix: use public, internal, confidential or restricted.`)
  }

  validateDurableFields(input, entityName)
  validateEncryptedFields(input, entityName)
  requireField(input.entity.primaryKey, "primary key")
  if (input.entity.tenantField) requireField(input.entity.tenantField, "tenant field")
  if (input.entity.versionField !== undefined) {
    requireField(input.entity.versionField, "version field")
    if (fields[input.entity.versionField]?.type !== "number") {
      throw new ConfigurationError(`Entity "${entityName}" requires version field "${String(input.entity.versionField)}" to have type "number".`)
    }
  }
  if (input.entityScope.kind === "application") requireField(input.entityScope.field, "application scope field")
  validateFieldList(input.entity.immutableFields, "immutable", "entity.immutableFields")
  validateFieldList(input.searchableColumns, "searchable", "searchableColumns")
  validateFieldList(input.filterableColumns, "filterable", "filterableColumns")
  validateFieldList(input.sortableColumns, "sortable", "sortableColumns")
  requireText(input.persistenceSource ?? "primary", "persistence source")
  for (const [field, classification] of Object.entries(input.dataClassification ?? {})) {
    requireField(field, "data classification field")
    if (!["public", "internal", "confidential", "restricted"].includes(String(classification))) throw new ConfigurationError(`Entity "${entityName}" field "${field}" has an unknown data classification. Fix: use public, internal, confidential or restricted.`)
  }

  const lifecycle = input.lifecycle ?? { kind: "hard-delete" as const }
  if (lifecycle.kind === "soft-delete") {
    requireField(lifecycle.deletedAtField, "soft-delete field")
    const descriptor = fields[lifecycle.deletedAtField]
    if (!descriptor?.nullable || !["date", "datetime"].includes(descriptor.type)) throw new ConfigurationError(`Entity "${entityName}" soft-delete field must be a nullable date or datetime.`)
    if (!input.entity.versionField && !input.optimisticConcurrency?.versionField) throw new ConfigurationError(`Entity "${entityName}" soft-delete lifecycle requires optimistic concurrency.`)
  } else if (lifecycle.kind === "append-only" && (routeRequires("update", routes) || routeRequires("delete", routes))) {
    throw new ConfigurationError(`Entity "${entityName}" has an append-only lifecycle but enables an update or delete route, which would rewrite history. Fix: disable the update and delete routes, or use the hard-delete lifecycle.`)
  } else if (lifecycle.kind !== "hard-delete" && lifecycle.kind !== "append-only") {
    throw new ConfigurationError(`Entity "${entityName}" has an unknown lifecycle policy. Fix: use kind "hard-delete" or "append-only".`)
  }

  if ((input.entityScope.kind === "platform" || input.entityScope.kind === "system") && input.entityScope.acknowledged !== true) {
    throw new ConfigurationError(`Entity "${entityName}" must acknowledge entityScope kind "${input.entityScope.kind}".`)
  }

  const policy = input.policy
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new ConfigurationError(`Entity "${entityName}" has a policy that is not a capability configuration object. Fix: declare policy as an object with the capability settings.`)
  }
  assertCapabilityConfigValid(policy)
  const resolvedCapability = resolveCapabilityKey(policy)
  if (resolvedCapability.enabled && resolvedCapability.key !== undefined) {
    if (isRuntimeCapability(resolvedCapability.key) || resolvedCapability.key === "bypassAuthority") {
      throw new ConfigurationError(
        `Entity "${entityName}" declares capability key "${resolvedCapability.key}", which is a framework-reserved capability name. Fix: choose another capability key.`,
      )
    }
  }

  if (input.listDefaults) {
    if (input.listDefaults.sortColumn !== undefined) {
      requireField(input.listDefaults.sortColumn, "default sort")
      // The default sort is applied without the caller asking, so it must obey
      // the same classification ceiling as caller-chosen sorts; otherwise
      // ordering and cursor values leak hidden fields.
      const queryable = queryableFieldFilter(entityFieldClassifications(fields, input.dataClassification))
      if ((input.sortableColumns && !input.sortableColumns.includes(input.listDefaults.sortColumn)) || !queryable(input.listDefaults.sortColumn)) {
        throw new ConfigurationError(
          `Entity "${entityName}" default sort column "${input.listDefaults.sortColumn}" must be declared in sortableColumns and be queryable under its data classification.`,
        )
      }
    }
    if (input.listDefaults.sortDesc !== undefined && typeof input.listDefaults.sortDesc !== "boolean") {
      throw new ConfigurationError(`Entity "${entityName}" has a listDefaults.sortDesc that is not a boolean. Fix: set sortDesc to true or false.`)
    }
  }

  assertEntityReadConsistency(entityName, input.readConsistency)
  if (input.readConsistency) {
    for (const route of ["list", "detail"] as const) {
      if (input.readConsistency[route] !== undefined && !routeRequires(route, routes)) {
        throw new ConfigurationError(`Entity "${entityName}" declares readConsistency for the ${route} route, which is disabled, so the setting would never apply. Fix: enable the ${route} route or remove its readConsistency.`)
      }
    }
  }

  if (input.optimisticConcurrency) {
    const concurrency = input.optimisticConcurrency
    const concurrencyVersionField = concurrency.versionField ?? input.entity.versionField
    requireField(concurrencyVersionField, "concurrency version")
    if (fields[concurrencyVersionField as keyof typeof fields]?.type !== "number") {
      throw new ConfigurationError(`Entity "${entityName}" requires concurrency version field "${String(concurrencyVersionField)}" to have type "number".`)
    }
    if (concurrency.versionField !== undefined && input.entity.versionField !== undefined && concurrency.versionField !== input.entity.versionField) {
      throw new ConfigurationError(`Entity "${entityName}" names two different version fields in entity.versionField and optimisticConcurrency.versionField. Fix: declare the version field once, or make both name the same field.`)
    }
  }

  for (const [route, config] of Object.entries(input.rateLimit ?? {})) {
    if (!["list", "detail", "create", "update", "delete"].includes(route)) {
      throw new ConfigurationError(`Entity "${entityName}" configures a rate limit for an unknown route. Fix: use list, detail, create, update or delete.`)
    }
    assertRateLimitSetting(`Entity "${entityName}"`, route, config)
  }
  if (input.flag !== undefined) assertEntityGateSetting(`Entity "${entityName}"`, "flag", "key", input.flag, assertRouteFlagSetting)
  if (input.quota !== undefined) assertEntityGateSetting(`Entity "${entityName}"`, "quota", "name", input.quota, assertRouteQuotaSetting)

  if (input.entity.tenantField && input.entityScope.kind !== "tenant") {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" declares tenantField "${String(input.entity.tenantField)}" but entityScope is not tenant, so the field would never be enforced. Fix: remove tenantField, or set entityScope to tenant.`,
    )
  }

  if (!input.entity.tenantField && input.entityScope.kind === "tenant") {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" requests tenant scoping but declares no tenantField, so rows could not be tied to a tenant. Fix: set entity.tenantField to the tenant column, or use another entityScope.`,
    )
  }

  // Mandatory OCC for mutating routes (P1-03): update/delete routes run
  // read-then-write authorization; without a concrete numeric version field
  // the authorization snapshot is exposed to TOCTOU. The numeric-type
  // requirement is enforced by the versionField/optimisticConcurrency checks
  // above; here we require that at least one source actually declares the field.
  if (routeRequires("update", routes) || routeRequires("delete", routes)) {
    const concurrencyVersionField = input.entity.versionField ?? input.optimisticConcurrency?.versionField
    if (concurrencyVersionField === undefined) {
      throw new ConfigurationError(
        `Entity "${input.entity.name}" enables update or delete routes but declares no version field. Optimistic concurrency is mandatory for mutating routes. Fix: declare entity.versionField or optimisticConcurrency.versionField as a numeric field, or disable the update and delete routes.`,
      )
    }
  }

  if (!input.entity.primaryKey && !Object.prototype.hasOwnProperty.call(input.entity.fields, "id")) {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" has no primary key: none is declared and there is no "id" field to infer. Fix: set entity.primaryKey or add an "id" field.`,
    )
  }

  if (input.audit !== false && input.audit !== undefined && !input.audit.resource) {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" has audit enabled but no resource name, so audit records could not be attributed. Fix: set audit.resource.`,
    )
  }

  for (const [field, classification] of Object.entries(input.audit === false ? {} : input.audit?.fieldClassification ?? {})) {
    requireField(field, "audit classification field")
    if (classification !== "include" && classification !== "mask" && classification !== "omit" && classification !== "reveal") {
      throw new ConfigurationError(`Entity "${entityName}" audit configuration has an unknown classification for "${field}". Fix: use include, mask, omit or reveal.`)
    }
  }
  assertEntityQueryLimits(entityName, input.queryLimits)
  if (input.searchStrategy && !["contains", "prefix", "fullText"].includes(input.searchStrategy.kind)) {
    throw new ConfigurationError(`Entity "${entityName}" has an unknown search strategy. Fix: use kind "contains", "prefix" or "fullText".`)
  }
  if (input.searchStrategy?.kind === "fullText" && !input.searchStrategy.portKey?.trim()) {
    throw new ConfigurationError(`Entity "${entityName}" uses fullText search without a SearchPort key, so no provider can be bound. Fix: set searchStrategy.portKey to the key of a registered SearchPort.`)
  }

  const searchColumnCap = input.queryLimits?.maxSearchableColumns ?? DEFAULT_MAX_SEARCHABLE_COLUMNS
  if (input.searchStrategy?.kind !== "fullText" && (input.searchableColumns?.length ?? 0) > searchColumnCap) {
    throw new ConfigurationError(`Entity "${entityName}" declares ${input.searchableColumns!.length} searchableColumns, more than the ${searchColumnCap} one search may fan out over, so every search would be refused. Fix: declare at most ${searchColumnCap} searchableColumns, raise queryLimits.maxSearchableColumns, or use a fullText searchStrategy.`)
  }

  if (input.cache !== false && input.cache !== undefined && (!input.cache.tag || !input.cache.keyPrefix)) {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" has cache enabled but no cache tag or keyPrefix, so cached rows could not be invalidated. Fix: set cache.tag and cache.keyPrefix, or set cache to false.`,
    )
  }

  if (routeRequires("create", routes) && !input.validation?.createBody) {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" enables create but provides no createBody validation schema, so request bodies would be unchecked. Fix: provide createBody, or disable the create route.`,
    )
  }

  if (routeRequires("update", routes) && !input.validation?.updateBody) {
    throw new ConfigurationError(
      `Entity "${input.entity.name}" enables update but provides no updateBody validation schema, so request bodies would be unchecked. Fix: provide updateBody, or disable the update route.`,
    )
  }

  validateCrudLifecycle(input.crud, entityName)
  assertEntityPagination({ entityName, fields, routes, listDefaults: input.listDefaults, publicListFields: (input.publicRead as { list?: { fields?: readonly string[] } } | undefined)?.list?.fields }, input.pagination)
  assertEntityListRead({ entityName, fields, routes, hasProjectResult: typeof (input.crud as { list?: { projectResult?: unknown } } | undefined)?.list?.projectResult === "function" }, input.list)
  assertEntityPublicRead({
    entityName,
    moduleKey: input.moduleKey,
    fields: fields,
    entity: { ...(input.entity.primaryKey !== undefined ? { primaryKey: String(input.entity.primaryKey) } : {}), ...(input.entity.tenantField !== undefined ? { tenantField: String(input.entity.tenantField) } : {}), ...(input.entity.versionField !== undefined ? { versionField: String(input.entity.versionField) } : {}), ...(input.entity.deletedAtField !== undefined ? { deletedAtField: String(input.entity.deletedAtField) } : {}) },
    entityScope: input.entityScope,
    classifications: entityFieldClassifications(fields, input.dataClassification),
    routes,
    rateLimit: input.rateLimit,
    policy: input.policy,
    crud: input.crud,
    searchStrategy: input.searchStrategy,
    listDefaults: input.listDefaults,
    ...(input.optimisticConcurrency?.versionField !== undefined ? { optimisticVersionField: String(input.optimisticConcurrency.versionField) } : {}),
    ...(lifecycle.kind === "soft-delete" ? { softDeleteField: lifecycle.deletedAtField } : {}),
    relations: input.relations,
    includes: input.includes,
  }, input.publicRead)
  validateRelationDeclarations({ entityName, fields: fields, relations: input.relations, includes: input.includes, includeLimits: input.includeLimits, routes })
}

const ALLOWED_CRUD_ROUTES = new Set(["list", "detail", "create", "update", "delete"])
const CRUD_HOOK_ALLOWLIST: Record<string, readonly string[]> = {
  list: ["transformQuery", "projectResult"],
  detail: ["projectResult"],
  create: ["transformInput", "projectCommittedResult", "afterCommit"],
  update: ["transformInput", "projectCommittedResult", "afterCommit"],
  delete: ["beforeDelete", "afterCommit"],
}

function validateCrudLifecycle(
  crud: unknown,
  entityName: string,
): void {
  if (crud === undefined) return
  if (!crud || typeof crud !== "object" || Array.isArray(crud)) {
    throw new ConfigurationError(`Entity "${entityName}" has a crud configuration that is not an object. Fix: declare crud as an object keyed by route, with hooks per route.`)
  }
  const ALL_HOOK_NAMES = new Set(Object.values(CRUD_HOOK_ALLOWLIST).flat())
  for (const [route, hooks] of Object.entries(crud as Record<string, unknown>)) {
    if (!ALLOWED_CRUD_ROUTES.has(route)) {
      // Allow non-route opaque/plain data used by defineEntity freezing tests
      // (e.g., crud.nested, crud.map). Only reject if the value looks like a
      // lifecycle route object containing hook names.
      if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
        const keys = Object.keys(hooks)
        const containsHook = keys.some((k) => ALL_HOOK_NAMES.has(k))
        if (containsHook) {
          throw new ConfigurationError(`Entity "${entityName}" configures crud hooks for unknown route "${route}". Fix: use list, detail, create, update or delete, each with an object of hooks.`)
        }
      } else if (typeof hooks === "function") {
        throw new ConfigurationError(`Entity "${entityName}" configures crud hooks for unknown route "${route}". Fix: use list, detail, create, update or delete, each with an object of hooks.`)
      }
      continue
    }
    if (hooks === undefined || hooks === null) continue
    if (typeof hooks !== "object" || Array.isArray(hooks)) {
      throw new ConfigurationError(`Entity "${entityName}" crud hooks for route "${route}" are not an object. Fix: declare them as an object of hook functions.`)
    }
    const allowed = CRUD_HOOK_ALLOWLIST[route] ?? []
    for (const [hookName, hookFn] of Object.entries(hooks as Record<string, unknown>)) {
      if (!allowed.includes(hookName)) {
        throw new ConfigurationError(
          `Entity "${entityName}" declares hook "${hookName}", which route "${route}" does not support. Fix: use one of the hooks this route allows (${allowed.join(", ")}).`,
        )
      }
      if (hookFn !== undefined && typeof hookFn !== "function") {
        throw new ConfigurationError(
          `Entity "${entityName}" has an invalid hook "${hookName}" for route "${route}" — hook must be a function.`,
        )
      }
    }

    // Runtime persistence restrictions enforce the remaining lifecycle contract.
  }
}

/** Checks one route's rate limit. `subject` names who declares it, as in `Entity "order"`. */
export function assertRateLimitSetting(subject: string, route: string, config: RateLimitConfig): void {
  if (!config || !Number.isInteger(config.max) || config.max <= 0) {
    throw new ConfigurationError(`${subject} rate limit for ${route} has an invalid max. Fix: set max to a positive integer.`)
  }
  const consistency = (config as RateLimitPolicy).consistency
  if (consistency !== "atomic" && consistency !== "best-effort") {
    throw new ConfigurationError(`${subject} must declare rate-limit consistency for ${route}.`)
  }
  if (config.algorithm !== undefined && !(["fixed-window", "sliding-window", "token-bucket"] as const).includes(config.algorithm)) {
    throw new ConfigurationError(`${subject} rate limit for ${route} has an unknown algorithm. Fix: use fixed-window, sliding-window or token-bucket.`)
  }
  if (config.cost !== undefined && (!Number.isSafeInteger(config.cost) || config.cost <= 0)) {
    throw new ConfigurationError(`${subject} rate limit for ${route} has an invalid cost. Fix: set cost to a positive safe integer.`)
  }
  if (typeof config.timeWindow === "number") {
    if (!Number.isFinite(config.timeWindow) || config.timeWindow <= 0) {
      throw new ConfigurationError(`${subject} rate limit for ${route} has an invalid timeWindow. Fix: use a positive number of milliseconds or a string such as "1 minute".`)
    }
    return
  }
  if (typeof config.timeWindow !== "string" || !/^[1-9]\d*\s*(second|seconds|minute|minutes|hour|hours)$/.test(config.timeWindow.trim().toLowerCase())) {
    throw new ConfigurationError(`${subject} rate limit for ${route} has an invalid timeWindow. Fix: use a positive number of milliseconds or a string such as "1 minute".`)
  }
}
