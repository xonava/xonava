import { ConfigurationError } from "../domain/errors"
import { assertAbacPoliciesMatchCatalog } from "../domain/abacBundleFactory"
import type { AbacModuleCatalog } from "../domain/abacCatalog"
import type { AbacPolicy } from "../domain/abacTypes"
import type { EntityScopeDefinition } from "./entityScope"

/** The read routes that can be public. Create, update and delete are never public. */
export type PublicReadRoute = "list" | "detail"

/**
 * The work an anonymous list may ask of the database. Every limit is required: there is no default for an anonymous caller, so
 * a public list cannot be declared without having decided how much it may cost. The tightest of these and the entity's own
 * `queryLimits` applies.
 */
export interface EntityPublicReadLimits {
  /** The largest `pageSize` (or `limit`) an anonymous caller may ask for. */
  readonly maxPageSize: number
  /** The deepest offset, in rows, an anonymous caller may page to. */
  readonly maxOffset: number
  /** The most predicate nodes an anonymous caller's filter may have. */
  readonly maxPredicateNodes: number
  /** The most sort keys an anonymous caller may ask for. */
  readonly maxSortFields: number
}

/** What a public read route declares: the policies an anonymous principal is evaluated against, and the fields it may see. */
export interface EntityPublicReadRouteConfig {
  /**
   * ABAC policies evaluated with the anonymous principal: no session, no user, role, branch or department, and the tenant the
   * route resolved, never one a caller named. They must be `read` policies of this entity's module in the entity's default scope
   * (`tenant_default` for a tenant entity, `platform_default` otherwise), with no activity window, no `userAttr` condition and
   * at least one `allow`. Anything else is a configuration error. The result is deny by default.
   */
  readonly policies: readonly AbacPolicy[]
  /**
   * The explicit projection: the only fields an anonymous response carries. There is no "all fields" form. A field the entity
   * classifies `confidential` or `restricted`, the tenant, application scope, soft-delete and version fields cannot be listed.
   * The same list bounds what an anonymous caller may filter, search, sort and ask for with `fields`.
   */
  readonly fields: readonly string[]
}

export interface EntityPublicListReadConfig extends EntityPublicReadRouteConfig {
  readonly limits: EntityPublicReadLimits
}

/**
 * Opt-in anonymous reads of an entity's list and/or detail route. Declaring it does not make anything public: a route is public
 * only when the application binds it to a route compiled `public`, and a CRUD route bound to a public route whose entity does
 * not declare the read for that action is refused when `CRUD()` builds its handlers.
 */
export interface EntityPublicReadConfig {
  /** The catalog the policies are checked against; its module key is the entity's. */
  readonly catalog: AbacModuleCatalog
  readonly list?: EntityPublicListReadConfig
  readonly detail?: EntityPublicReadRouteConfig
}

const LIMIT_KEYS = ["maxPageSize", "maxOffset", "maxPredicateNodes", "maxSortFields"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** The ABAC mode and the only policy scope an anonymous principal can match for an entity scope. */
export function publicReadPolicyScope(entityScope: Pick<EntityScopeDefinition, "kind">): { readonly mode: "tenant" | "platform"; readonly scopeType: "tenant_default" | "platform_default" } {
  return entityScope.kind === "tenant" ? { mode: "tenant", scopeType: "tenant_default" } : { mode: "platform", scopeType: "platform_default" }
}

function containsUserAttribute(node: unknown): boolean {
  if (typeof node !== "object" || node === null) return false
  if (Array.isArray(node)) return node.some(containsUserAttribute)
  const record = node as Record<string, unknown>
  return Object.hasOwn(record, "userAttr") || Object.values(record).some(containsUserAttribute)
}

export interface PublicReadValidationInput {
  readonly entityName: string
  readonly moduleKey: string
  readonly fields: Readonly<Record<string, unknown>>
  readonly entity: {
    readonly primaryKey?: string
    readonly tenantField?: string
    readonly versionField?: string
    readonly deletedAtField?: string
  }
  readonly entityScope: EntityScopeDefinition
  readonly classifications: Readonly<Record<string, string>>
  readonly routes: { readonly list: boolean; readonly detail: boolean }
  readonly rateLimit: Readonly<Record<string, { readonly failureMode?: string } | undefined>> | undefined
  readonly policy: { readonly skipCapabilityCheck?: boolean | undefined; readonly customCapabilityKey?: string | undefined }
  readonly crud: unknown
  readonly searchStrategy: { readonly kind: string } | undefined
  readonly listDefaults: { readonly sortColumn?: string } | undefined
  readonly optimisticVersionField?: string
  readonly softDeleteField?: string
  readonly relations: unknown
  readonly includes: { readonly list?: readonly string[]; readonly detail?: readonly string[] } | undefined
}

/**
 * Definition-time validation of `publicRead`. Everything an anonymous read depends on is decided here, so a declaration that
 * cannot be served safely fails when the entity is defined, not at the first request: the policies, the projection, the limits,
 * the rate limit (an anonymous route must be limited), the capability policy and the hooks that would run caller-influenced code.
 */
export function assertEntityPublicRead(input: PublicReadValidationInput, publicRead: unknown): void {
  if (publicRead === undefined) return
  const where = `Entity "${input.entityName}" publicRead`
  if (!isPlainObject(publicRead)) throw new ConfigurationError(`${where} must be an object.`)
  for (const key of Object.keys(publicRead)) {
    if (key !== "catalog" && key !== "list" && key !== "detail") throw new ConfigurationError(`${where} has unknown key "${key}". Allowed: catalog, list, detail.`)
  }
  if (publicRead.list === undefined && publicRead.detail === undefined) throw new ConfigurationError(`${where} declares neither a list nor a detail read.`)
  if (input.entityScope.kind === "system") throw new ConfigurationError(`${where} cannot be declared for a system-scoped entity.`)
  if (input.policy.skipCapabilityCheck !== true || input.policy.customCapabilityKey !== undefined) {
    throw new ConfigurationError(`${where} requires policy.skipCapabilityCheck: an anonymous caller holds no module capability, so an entity gated by a capability key cannot be read publicly.`)
  }
  const catalog = publicRead.catalog as AbacModuleCatalog | undefined
  if (!isPlainObject(catalog) || typeof catalog.moduleKey !== "string" || !isPlainObject(catalog.fields) || !Array.isArray(catalog.actions)) {
    throw new ConfigurationError(`${where}.catalog must be an ABAC module catalog (see defineAbacModule).`)
  }
  if (catalog.moduleKey !== input.moduleKey) throw new ConfigurationError(`${where}.catalog is for module "${catalog.moduleKey}", not "${input.moduleKey}".`)
  if (!catalog.actions.includes("read")) throw new ConfigurationError(`${where}.catalog does not list the "read" action.`)
  for (const field of Object.keys(catalog.fields)) {
    if (!Object.hasOwn(input.fields, field)) throw new ConfigurationError(`${where}.catalog lists "${field}", which is not a field of the entity.`)
  }
  const structural = new Set([input.entity.tenantField, input.entity.versionField, input.optimisticVersionField, input.entity.deletedAtField, input.softDeleteField, (input.entityScope as { readonly field?: string }).field].filter((field): field is string => typeof field === "string"))
  const expected = publicReadPolicyScope(input.entityScope)
  const rateLimit = input.rateLimit ?? {}
  for (const route of ["list", "detail"] as const) {
    const declared = publicRead[route]
    if (declared === undefined) continue
    const label = `${where}.${route}`
    if (!input.routes[route]) throw new ConfigurationError(`${label} is declared but the entity disables the ${route} route.`)
    if (!isPlainObject(declared)) throw new ConfigurationError(`${label} must be an object.`)
    const allowedKeys = route === "list" ? ["policies", "fields", "limits"] : ["policies", "fields"]
    for (const key of Object.keys(declared)) if (!allowedKeys.includes(key)) throw new ConfigurationError(`${label} has unknown key "${key}". Allowed: ${allowedKeys.join(", ")}.`)

    const fields = declared.fields
    if (!Array.isArray(fields) || fields.length === 0) throw new ConfigurationError(`${label}.fields must list the fields an anonymous response carries; there is no "all fields" form.`)
    if (new Set(fields).size !== fields.length) throw new ConfigurationError(`${label}.fields lists a field twice.`)
    for (const field of fields) {
      if (typeof field !== "string" || !Object.hasOwn(input.fields, field)) throw new ConfigurationError(`${label}.fields lists "${String(field)}", which is not a field of the entity.`)
      if (structural.has(field)) throw new ConfigurationError(`${label}.fields cannot list "${field}": it is a tenant, scope, version or soft-delete field.`)
      const classification = Object.hasOwn(input.classifications, field) ? input.classifications[field] : undefined
      if (classification === "confidential" || classification === "restricted") {
        throw new ConfigurationError(`${label}.fields cannot list "${field}": it is classified ${classification}.`)
      }
    }

    const policies = declared.policies
    if (!Array.isArray(policies) || policies.length === 0) throw new ConfigurationError(`${label}.policies must hold at least one policy.`)
    for (const policy of policies as AbacPolicy[]) {
      if (!isPlainObject(policy) || !isPlainObject(policy.source) || !isPlainObject(policy.payload)) throw new ConfigurationError(`${label}.policies holds a value that is not a policy.`)
      const id = String(policy.source.policyId)
      if (policy.moduleKey !== input.moduleKey) throw new ConfigurationError(`${label} policy "${id}" is for module "${String(policy.moduleKey)}", not "${input.moduleKey}".`)
      if (policy.source.scopeType !== expected.scopeType) throw new ConfigurationError(`${label} policy "${id}" has scope type "${String(policy.source.scopeType)}"; an anonymous principal has no user, role, branch or department, so only "${expected.scopeType}" applies to this entity.`)
      if ((policy.source.startsAt ?? null) !== null || (policy.source.endsAt ?? null) !== null) throw new ConfigurationError(`${label} policy "${id}" declares an activity window; public policies are evaluated without a clock.`)
      if (policy.effect !== "allow" && policy.effect !== "deny") throw new ConfigurationError(`${label} policy "${id}" has an invalid effect.`)
      const { actions, capabilities, fieldAccess } = policy.payload
      if (!Array.isArray(actions) || actions.length !== 1 || actions[0] !== "read") throw new ConfigurationError(`${label} policy "${id}" must govern exactly the "read" action.`)
      if (!Array.isArray(capabilities) || capabilities.length !== 0) throw new ConfigurationError(`${label} policy "${id}" cannot grant capabilities to an anonymous principal.`)
      if (fieldAccess?.write !== undefined && fieldAccess.write.length > 0) throw new ConfigurationError(`${label} policy "${id}" cannot grant write access.`)
      if (containsUserAttribute((policy.payload as { conditions?: unknown }).conditions)) throw new ConfigurationError(`${label} policy "${id}" reads a user attribute; an anonymous principal has none.`)
    }
    if (!(policies as AbacPolicy[]).some((policy) => policy.effect === "allow")) throw new ConfigurationError(`${label}.policies holds no allow policy, so nothing would ever be readable.`)
    assertAbacPoliciesMatchCatalog({ moduleKey: input.moduleKey, catalog, policies: policies as AbacPolicy[], context: {} })

    const limit = rateLimit[route]
    if (limit === undefined) throw new ConfigurationError(`${label} requires a rate limit: declare rateLimit.${route}. An anonymous route is limited per client.`)
    if (limit.failureMode === "fail-open") throw new ConfigurationError(`${label} requires a rate limit that fails closed.`)

    if (route === "list") {
      const limits = (declared as { limits?: unknown }).limits
      if (!isPlainObject(limits)) throw new ConfigurationError(`${label}.limits is required: ${LIMIT_KEYS.join(", ")}.`)
      for (const key of Object.keys(limits)) if (!(LIMIT_KEYS as readonly string[]).includes(key)) throw new ConfigurationError(`${label}.limits has unknown key "${key}".`)
      for (const key of LIMIT_KEYS) {
        const value = limits[key]
        if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new ConfigurationError(`${label}.limits.${key} must be a positive safe integer.`)
      }
      if ((limits.maxPageSize as number) > 100) throw new ConfigurationError(`${label}.limits.maxPageSize cannot exceed 100.`)
      const sortColumn = input.listDefaults?.sortColumn
      if (sortColumn !== undefined && !fields.includes(sortColumn)) throw new ConfigurationError(`${label} default sort column "${sortColumn}" is not in the public fields; the order of rows would reveal it.`)
      if (input.searchStrategy?.kind === "fullText") throw new ConfigurationError(`${label} cannot use a fullText search strategy: the index may cover fields the projection hides.`)
      if ((input.crud as { list?: { transformQuery?: unknown; projectResult?: unknown } } | undefined)?.list?.transformQuery !== undefined || (input.crud as { list?: { projectResult?: unknown } } | undefined)?.list?.projectResult !== undefined) {
        throw new ConfigurationError(`${label} cannot be combined with a list transformQuery or projectResult hook.`)
      }
    } else if ((input.crud as { detail?: { projectResult?: unknown } } | undefined)?.detail?.projectResult !== undefined) {
      throw new ConfigurationError(`${label} cannot be combined with a detail projectResult hook.`)
    }
    // The first level of an include allowlist is checkable now; deeper levels and the targets' own declarations are checked
    // when the relation targets can be resolved (CRUD() and OpenAPI generation, see assertPublicReadIncludes).
    for (const path of input.includes?.[route] ?? []) {
      const first = path.split(".")[0]!
      const relation = (input.relations as Record<string, { localKey?: string }> | undefined)?.[first]
      if (relation?.localKey !== undefined && !fields.includes(relation.localKey) && !path.includes(".")) {
        throw new ConfigurationError(`${label}.fields must list "${relation.localKey}", the key of the included relation "${first}".`)
      }
    }
  }
}
