import { encryptedFieldsOf, hasEncryptedFields, type EncryptionEntity } from "@xonava/core/encryption"
import { buildAuditRecord } from "@xonava/core/events"
import {
  ConfigurationError,
  ValidationError,
  Predicate,
  markTrustedPredicate,
  projectResponseRecord,
  resolveFieldReadOverrides,
  type PredicateNode,
  type PredicatePrimitive,
  type RequestContext,
} from "@xonava/core/domain"
import {
  assertPublicReadIncludes,
  parseIncludeParameter,
  prepareIncludes,
  resolveIncludeAllowlist,
  resolveIncludePlan,
  structuralScopeFor,
  type AuthorizedIncludeReader,
  type CompiledEntityDefinition,
  type IncludePlan,
  type IncludeReadRequest,
  compileIncludeBudget,
  type IncludeBudget,
  type IncludeNode,
  type IncludeRoute,
  type PreparedIncludes,
  type RelationTargetDefinition,
} from "@xonava/core/entity"
import { guardPersistenceIo } from "@xonava/core/operation"
import { requestIo, systemIoClock } from "../requestIo"
import type { ReadConsistencyDeclaration } from "@xonava/core/query"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import type { AbacBundle } from "../../server"
import { writeReadAudit } from "./readAudit"
import type { CrudOptions, CrudShared, SelectableRow } from "./types"
import { capabilityModeOf, createShared, crudRoutesOf, getRequestIp, withScopedPersistence } from "./shared"
import { pickPublicFields, readConsistencyRouteFor, resolvePublicReadAccess, type PublicReadAccess } from "./publicRead"

type AnyCompiled = CompiledEntityDefinition<any, any, any, any, any, any, any>
type AnyOptions = CrudOptions<any, any, any, any, any>

/** The entities an entity's include allowlists read, each with the handler options a direct read of it would use. */
export interface CrudIncludeConfig {
  readonly root: AnyCompiled
  readonly budget: IncludeBudget
  readonly targets: ReadonlyMap<RelationTargetDefinition, AnyOptions>
}

/** The read route an included relation takes: a to-one relation reads like a detail, a to-many like a list. */
const routeOfRelation = (kind: string): "list" | "detail" => (kind === "one-to-many" ? "list" : "detail")

/**
 * Resolves both allowlists of `compiled` at construction (so a bad relation fails at startup, not on the first request)
 * and checks every entity they read can be read through an include: the read route the relation needs is enabled
 * (a to-one relation reads like a detail, a to-many like a list) and the entity has no representation hook (a hook's
 * output cannot be reproduced for a row read as a relation, so such an entity is refused instead of being included
 * without it). Returns undefined for an entity without include allowlists.
 */
export function buildCrudIncludeConfig(
  compiled: AnyCompiled,
  runtime: { readonly auditSinkFactory?: unknown },
  optionsFor: (target: AnyCompiled) => AnyOptions,
  /** The routes of `compiled` that are bound public: each of their include allowlists may reach only entities that declare a public read. */
  publicRoutes: readonly IncludeRoute[] = [],
  /** What one request may include, with the runtime's defaults applied. */
  budget: IncludeBudget = compileIncludeBudget(compiled.entity.name, compiled.includeLimits),
): CrudIncludeConfig | undefined {
  for (const route of publicRoutes) assertPublicReadIncludes(compiled, route, budget)
  const routes: IncludeRoute[] = ["list", "detail"]
  const targets = new Map<RelationTargetDefinition, AnyOptions>()
  for (const route of routes) {
    for (const step of resolveIncludeAllowlist(compiled, route, budget).steps.values()) {
      const target = step.target as AnyCompiled
      const targetKey = step.targetKey
      if (encryptedFieldsOf(target.entity as unknown as EncryptionEntity).has(targetKey)) throw new ConfigurationError(`Entity "${compiled.entity.name}" include path "${step.path}" joins on the encrypted field "${targetKey}" of "${target.entity.name}". Fix: join on a plain field.`)
      const needed = step.kind === "one-to-many" ? "list" : "detail"
      if (target.routes[needed] === false) {
        throw new ConfigurationError(`Entity "${compiled.entity.name}" include path "${step.path}" reads entity "${target.entity.name}", whose ${needed} route is disabled, so related rows could not be read. Fix: enable that route on the target entity, or remove the include.`)
      }
      if (targets.has(target)) continue
      const name = target.entity.name
      if (compiled.cache !== false && hasEncryptedFields(target.entity as unknown as EncryptionEntity)) {
        throw new ConfigurationError(`Entity "${compiled.entity.name}" caches its responses and includes entity "${name}", which has encrypted fields, so the cache would hold them as plaintext. Fix: set cache: false, or remove the include.`)
      }
      if (typeof target.crud.detail?.projectResult === "function" || typeof target.crud.list?.projectResult === "function") {
        throw new ConfigurationError(`Entity "${compiled.entity.name}" includes entity "${name}", which declares a representation hook (projectResult); an included row cannot reproduce it. Fix: remove the hook or the include.`)
      }
      if (target.audit !== false && target.audit.readAudit === true && !runtime.auditSinkFactory) {
        throw new ConfigurationError(`Entity "${compiled.entity.name}" includes entity "${name}", which audits reads, but no auditSinkFactory was provided to CRUD(), so the read could not be audited. Fix: pass an auditSinkFactory, or disable read audit on the target.`)
      }
      targets.set(target, optionsFor(target))
    }
  }
  return targets.size === 0 ? undefined : Object.freeze({ root: compiled, budget, targets })
}

/** The `include` query parameter of a request, parsed and validated against the route's allowlist. `undefined` when absent. */
export function resolveRequestedIncludes(config: CrudIncludeConfig | undefined, route: IncludeRoute, values: readonly string[]): IncludePlan | undefined {
  if (values.length === 0) return undefined
  if (values.length > 1) throw new ValidationError("include must be given once")
  if (!config) throw new ValidationError("include is not available on this route")
  return resolveIncludePlan(config.root, route, parseIncludeParameter(values[0]!), config.budget)
}

/**
 * Reads included entities through each target's own read authorization: the target's capability and ABAC read decision
 * (`enforceReadAccess`), its ABAC read scope and structural scope (tenant, application, active-row filter) as filter,
 * and its field plan (`projectResponseRecord` with the record-level overrides) as representation. These are the
 * functions the target's list and detail handlers call; nothing is re-implemented here.
 */
interface TargetAccess {
  readonly options: AnyOptions
  readonly bundle: AbacBundle | undefined
  readonly readScopeFilter: PredicateNode | undefined
  readonly structural: PredicateNode | undefined
  /** The projection of a public read: nothing outside it is returned. */
  readonly publicAccess?: PublicReadAccess
}

export class CrudIncludeReader implements AuthorizedIncludeReader {
  private readonly access = new Map<RelationTargetDefinition | string, TargetAccess>()
  private readonly publicTargets = new Map<RelationTargetDefinition, AnyOptions>()
  private readonly read = new Map<RelationTargetDefinition, number>()

  constructor(
    private readonly config: CrudIncludeConfig,
    private readonly request: Request,
    private readonly context: RequestContext,
    private readonly base: PersistenceProvider,
    /** The class the root read declared. Included rows are read under it, through the same persistence as the root. */
    private readonly consistency?: ReadConsistencyDeclaration,
    /** The root route is public: every included entity is read as the anonymous principal under its own public policies. */
    private readonly publicRoute = false,
  ) {}

  /** The authorization of one target for one relation route: its ABAC read decision and scope, and its structural scope. */
  private async authorizeFor(options: AnyOptions, publicAccess: PublicReadAccess | undefined): Promise<TargetAccess> {
    const routes = crudRoutesOf(options)
    const shared = createShared(options, routes, capabilityModeOf(options))
    const bundle = await shared.enforceReadAccess(this.request, this.context, publicAccess)
    const readScope = shared.buildReadScope(bundle)
    const structural = structuralScopeFor(options.entity, this.context.scope, options.entityScope)
    return { options, bundle, readScopeFilter: readScope.filter, structural, ...(publicAccess ? { publicAccess } : {}) }
  }

  async authorize(target: RelationTargetDefinition): Promise<void> {
    const options = this.config.targets.get(target)
    if (!options) throw new ConfigurationError(`Entity "${target.entity.name}" is not an include target of this route. Fix: declare it in the includes of the route that reads it.`)
    // A public read is authorized per relation route (a to-one relation reads like a detail, a to-many like a list), when the
    // relation is read: the target's own public declaration for that route is what authorizes it.
    if (this.publicRoute) { this.publicTargets.set(target, options); return }
    this.access.set(target, await this.authorizeFor(options, undefined))
  }

  private async accessOf(node: IncludeNode): Promise<TargetAccess> {
    const target = node.target
    if (!this.publicRoute) {
      const access = this.access.get(target)
      if (!access) throw new ConfigurationError(`Entity "${target.entity.name}" was read before it was authorized, which would skip its authorization. Fix: authorize every include target before reading it.`)
      return access
    }
    const options = this.publicTargets.get(target)
    if (!options) throw new ConfigurationError(`Entity "${target.entity.name}" was read before it was authorized, which would skip its authorization. Fix: authorize every include target before reading it.`)
    const route = routeOfRelation(node.kind)
    const key = `${route}:${target.entity.name}:${target.moduleKey}`
    const known = this.access.get(key)
    if (known) return known
    const access = await this.authorizeFor(options, await resolvePublicReadAccess(options, route))
    this.access.set(key, access)
    return access
  }

  async readPage(request: IncludeReadRequest) {
    const target = request.node.target
    const access = await this.accessOf(request.node)
    const { options, bundle, readScopeFilter, structural } = access
    const entity = options.entity
    // A tenant entity is read through the tenant-scoped provider (which also re-checks every returned row's tenant);
    // an entity without a tenant field is refused by it, so only tenant entities take that path. The request's deadline
    // and cancellation guard every lookup, as they guard the root read.
    const scoped = entity.tenantField ? withScopedPersistence(this.context, this.base) : this.base
    const persistence = guardPersistenceIo(scoped, { clock: systemIoClock, io: requestIo(this.context) })
    // Mandatory scopes are trusted and conjoined flat, exactly as the list handler does, so only the key membership is charged to the query budget.
    const mandatory: PredicateNode[] = [
      ...(structural ? [markTrustedPredicate(structural)] : []),
      ...(readScopeFilter ? [readScopeFilter] : []),
    ]
    const filter = Predicate.and(...mandatory, Predicate.in(request.node.targetKey, request.keys as PredicatePrimitive[]))
    const repository = internalRepositoryForDescriptor(persistence, entity)
    const result = await repository.findMany({
      filter,
      sort: [{ field: entity.primaryKey ?? "id", direction: "asc" }],
      pagination: { kind: "offset", page: request.page, pageSize: request.pageSize },
      ...(this.consistency !== undefined ? { consistency: this.consistency } : {}),
    }, request.io)
    const entries = result.rows.map((durable) => {
      const projected = projectResponseRecord({
        entity,
        record: durable as Record<string, unknown>,
        ...(bundle ? { overrides: resolveFieldReadOverrides({ policies: bundle.policies, moduleKey: options.moduleKey, record: durable as Record<string, unknown> }) } : {}),
      }) as Readonly<Record<string, unknown>>
      return {
        key: (durable as Record<string, unknown>)[request.node.targetKey],
        row: access.publicAccess ? pickPublicFields(projected, access.publicAccess) : projected,
      }
    })
    this.read.set(target, (this.read.get(target) ?? 0) + entries.length)
    return { entries, pageSize: result.pageSize }
  }

  /** Writes the read-audit records of every included entity that audits reads, as the entity's own list handler would. */
  async audit(runtime: AnyOptions, request: Request, shared: CrudShared<any, any, any, any, any>): Promise<void> {
    if (this.context.identity.actor.kind === "anonymous" || !runtime.auditSinkFactory) return
    for (const [target, rows] of this.read) {
      // Only a target that was authorized is ever read, and every authorized target is one of the config's.
      const options = this.config.targets.get(target)!
      if (!options.audit?.readAudit || options.audit.enabled === false) continue
      await writeReadAudit(shared.deps.telemetry, () => runtime.auditSinkFactory!(this.context).write(buildAuditRecord({
        id: crypto.randomUUID(),
        occurredAt: new Date(),
        actor: this.context.identity.actor,
        action: `${options.audit!.resource}.readList`,
        resourceType: options.audit!.resource,
        resourceId: "",
        tenantId: this.context.scope.kind === "tenant" ? this.context.scope.tenantId : null,
        metadata: {
          ipAddress: getRequestIp(request, shared.deps.resolveClientIp, shared.deps.resolveHttpMetadata),
          scopeId: this.context.scopeId,
          via: "include",
          resultCount: rows,
        },
      })))
    }
  }
}

/**
 * An included relation is read from the same source as the root, so the class the root declared must also be one the
 * target's own read route accepts (a to-one relation reads like a detail, a to-many like a list), with a bound no tighter
 * than that route's floor. Otherwise the request is refused (400) instead of reading that relation from a different source.
 */
function assertIncludesAcceptConsistency(config: CrudIncludeConfig, nodes: readonly IncludeNode[], declaration: ReadConsistencyDeclaration, publicRoute: boolean): void {
  const requested = typeof declaration === "string" ? declaration : declaration.class
  for (const node of nodes) {
    const options = config.targets.get(node.target)
    if (!options) throw new ConfigurationError(`Entity "${node.target.entity.name}" is not an include target of this route. Fix: declare it in the includes of the route that reads it.`)
    const route = readConsistencyRouteFor(options.readConsistency, routeOfRelation(node.kind), publicRoute)
    if (!(route.allow as readonly string[]).includes(requested)) {
      throw new ValidationError(`include ${node.path} is read from the same source as the root, but entity "${node.target.entity.name}" does not accept consistency=${requested}`)
    }
    // A route that allows bounded-stale always has a floor (validated when the entity is defined).
    if (typeof declaration === "object" && declaration.maxLagMs < route.minLagMs!) {
      throw new ValidationError(`include ${node.path} is read from the same source as the root, but entity "${node.target.entity.name}" requires maxLagMs of at least ${route.minLagMs}`)
    }
    assertIncludesAcceptConsistency(config, node.children, declaration, publicRoute)
  }
}

/** Authorizes every include target before the root is read. A denied target fails the whole request. */
export async function prepareRequestedIncludes(args: {
  readonly config: CrudIncludeConfig
  readonly plan: IncludePlan
  readonly request: Request
  readonly context: RequestContext
  /** The persistence the root is read through; included rows are read through the same one, so a response comes from one source. */
  readonly persistence: PersistenceProvider
  /** The class the root read declared, if any. */
  readonly consistency?: ReadConsistencyDeclaration
  /** The root route is public. */
  readonly publicRoute?: boolean
}): Promise<{ readonly prepared: PreparedIncludes; readonly reader: CrudIncludeReader }> {
  if (args.consistency !== undefined) assertIncludesAcceptConsistency(args.config, args.plan.nodes, args.consistency, args.publicRoute === true)
  const reader = new CrudIncludeReader(args.config, args.request, args.context, args.persistence, args.consistency, args.publicRoute === true)
  const prepared = await prepareIncludes({ plan: args.plan, reader })
  return { prepared, reader }
}

/** Runs the batched lookups and attaches the rows, then writes the read audit of the entities that audit reads. */
export async function attachRequestedIncludes<TRow extends SelectableRow>(args: {
  readonly shared: CrudShared<any, any, any, any, any>
  readonly prepared: PreparedIncludes
  readonly reader: CrudIncludeReader
  readonly request: Request
  readonly context: RequestContext
  readonly rows: readonly TRow[]
}): Promise<Array<TRow & Record<string, unknown>>> {
  const rows = await args.prepared.attach(args.rows, { io: requestIo(args.context) })
  await args.reader.audit(args.shared.options, args.request, args.shared)
  return rows
}
