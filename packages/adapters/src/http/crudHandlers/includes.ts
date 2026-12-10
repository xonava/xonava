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
  includeTargets,
  parseIncludeParameter,
  resolveReadConsistencyRoute,
  prepareIncludes,
  resolveIncludePlan,
  structuralScopeFor,
  type AuthorizedIncludeReader,
  type CompiledEntityDefinition,
  type IncludePlan,
  type IncludeReadRequest,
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
import type { CrudOptions, CrudShared, SelectableRow } from "./types"
import { capabilityModeOf, createShared, crudRoutesOf, getRequestIp, withScopedPersistence } from "./shared"

type AnyCompiled = CompiledEntityDefinition<any, any, any, any, any, any, any>
type AnyOptions = CrudOptions<any, any, any, any, any>

/** The entities an entity's include allowlists read, each with the handler options a direct read of it would use. */
export interface CrudIncludeConfig {
  readonly root: AnyCompiled
  readonly targets: ReadonlyMap<RelationTargetDefinition, AnyOptions>
}

/**
 * Resolves both allowlists of `compiled` at construction (so a bad relation fails at startup, not on the first request)
 * and checks every entity they read can be read through an include: the read route the relation needs is enabled and
 * the entity has no representation hook (a hook's output cannot be reproduced for a row read as a relation, so such an
 * entity is refused instead of being included without it). Returns undefined for an entity without include allowlists.
 */
export function buildCrudIncludeConfig(
  compiled: AnyCompiled,
  runtime: { readonly auditSinkFactory?: unknown },
  optionsFor: (target: AnyCompiled) => AnyOptions,
): CrudIncludeConfig | undefined {
  const routes: IncludeRoute[] = ["list", "detail"]
  const wanted = routes.filter((route) => (compiled.includes?.[route]?.length ?? 0) > 0)
  if (wanted.length === 0) return undefined
  const targets = new Map<RelationTargetDefinition, AnyOptions>()
  for (const route of wanted) {
    for (const target of includeTargets(compiled, route)) {
      if (targets.has(target)) continue
      const name = target.entity.name
      if (typeof target.crud?.detail?.projectResult === "function" || typeof target.crud?.list?.projectResult === "function") {
        throw new ConfigurationError(`Entity "${compiled.entity.name}" includes entity "${name}", which declares a representation hook (projectResult); an included row cannot reproduce it. Remove the hook or the include.`)
      }
      if (target.audit !== false && target.audit.readAudit === true && !runtime.auditSinkFactory) {
        throw new ConfigurationError(`Entity "${compiled.entity.name}" includes entity "${name}", which audits reads, but no auditSinkFactory was provided to CRUD().`)
      }
      targets.set(target, optionsFor(target))
    }
  }
  // The read route each relation needs must be enabled on its target: a to-one relation reads like a detail, a to-many like a list.
  assertTargetRoutes(compiled, wanted)
  return Object.freeze({ root: compiled, targets })
}

function assertTargetRoutes(compiled: AnyCompiled, routes: readonly IncludeRoute[]): void {
  for (const route of routes) {
    for (const path of compiled.includes?.[route] ?? []) {
      const segments = path.split(".")
      let owner: AnyCompiled = compiled
      for (const segment of segments) {
        const relation = owner.relations?.[segment]
        if (!relation) break
        const target = relation.target() as AnyCompiled
        const needed = relation.kind === "one-to-many" ? "list" : "detail"
        if (target.routes[needed] === false) {
          throw new ConfigurationError(`Entity "${compiled.entity.name}" include path "${path}" reads entity "${target.entity.name}", whose ${needed} route is disabled.`)
        }
        owner = target
      }
    }
  }
}

/** The `include` query parameter of a request, parsed and validated against the route's allowlist. `undefined` when absent. */
export function resolveRequestedIncludes(config: CrudIncludeConfig | undefined, route: IncludeRoute, values: readonly string[]): IncludePlan | undefined {
  if (values.length === 0) return undefined
  if (values.length > 1) throw new ValidationError("include must be given once")
  if (!config) throw new ValidationError("include is not available on this route")
  return resolveIncludePlan(config.root, route, parseIncludeParameter(values[0]!))
}

/**
 * Reads included entities through each target's own read authorization: the target's capability and ABAC read decision
 * (`enforceReadAccess`), its ABAC read scope and structural scope (tenant, application, active-row filter) as filter,
 * and its field plan (`projectResponseRecord` with the record-level overrides) as representation. These are the
 * functions the target's list and detail handlers call; nothing is re-implemented here.
 */
export class CrudIncludeReader implements AuthorizedIncludeReader {
  private readonly access = new Map<RelationTargetDefinition, {
    readonly options: AnyOptions
    readonly bundle: AbacBundle | undefined
    readonly readScopeFilter: PredicateNode | undefined
    readonly structural: PredicateNode | undefined
  }>()
  private readonly read = new Map<RelationTargetDefinition, { rows: number; paths: Set<string> }>()

  constructor(
    private readonly config: CrudIncludeConfig,
    private readonly request: Request,
    private readonly context: RequestContext,
    private readonly base: PersistenceProvider,
    /** The class the root read declared. Included rows are read under it, through the same persistence as the root. */
    private readonly consistency?: ReadConsistencyDeclaration,
  ) {}

  async authorize(target: RelationTargetDefinition): Promise<void> {
    if (this.access.has(target)) return
    const options = this.config.targets.get(target)
    if (!options) throw new ConfigurationError(`Entity "${target.entity.name}" is not an include target of this route.`)
    const routes = crudRoutesOf(options)
    const shared = createShared(options, routes, capabilityModeOf(options))
    const bundle = await shared.enforceReadAccess(this.request, this.context)
    const readScope = shared.buildReadScope(bundle)
    const structural = structuralScopeFor(options.entity, this.context.scope, options.entityScope)
    this.access.set(target, { options, bundle, readScopeFilter: readScope.filter, structural })
  }

  async readPage(request: IncludeReadRequest) {
    const target = request.node.target
    const access = this.access.get(target)
    if (!access) throw new ConfigurationError(`Entity "${target.entity.name}" was read before it was authorized.`)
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
    const entries = result.rows.map((durable) => ({
      key: (durable as Record<string, unknown>)[request.node.targetKey],
      row: projectResponseRecord({
        entity,
        record: durable as Record<string, unknown>,
        ...(bundle ? { overrides: resolveFieldReadOverrides({ policies: bundle.policies, moduleKey: options.moduleKey, record: durable as Record<string, unknown> }) } : {}),
      }) as Readonly<Record<string, unknown>>,
    }))
    const tally = this.read.get(target) ?? { rows: 0, paths: new Set<string>() }
    tally.rows += entries.length
    tally.paths.add(request.node.path)
    this.read.set(target, tally)
    return { entries, pageSize: result.pageSize }
  }

  /** Writes the read-audit records of every included entity that audits reads, as the entity's own list handler would. */
  async audit(runtime: AnyOptions, request: Request, shared: CrudShared<any, any, any, any, any>): Promise<void> {
    if (this.context.identity.actor.kind === "anonymous" || !runtime.auditSinkFactory) return
    for (const [target, tally] of this.read) {
      const options = this.config.targets.get(target)
      if (!options?.audit?.readAudit || options.audit.enabled === false) continue
      try {
        await runtime.auditSinkFactory(this.context).write(buildAuditRecord({
          id: crypto.randomUUID(),
          occurredAt: new Date(),
          actor: this.context.identity.actor,
          action: `${options.audit.resource}.readList`,
          resourceType: options.audit.resource,
          resourceId: "",
          tenantId: this.context.scope.kind === "tenant" ? this.context.scope.tenantId : null,
          metadata: {
            ipAddress: getRequestIp(request, shared.deps.resolveClientIp, shared.deps.resolveHttpMetadata),
            scopeId: this.context.scopeId,
            via: "include",
            resultCount: tally.rows,
          },
        }))
      } catch {
        // Best-effort read audit, as for list reads: a sink failure must not fail the read.
      }
    }
  }
}

/**
 * An included relation is read from the same source as the root, so the class the root declared must also be one the
 * target's own read route accepts (a to-one relation reads like a detail, a to-many like a list), with a bound no tighter
 * than that route's floor. Otherwise the request is refused (400) instead of reading that relation from a different source.
 */
function assertIncludesAcceptConsistency(config: CrudIncludeConfig, nodes: readonly IncludeNode[], declaration: ReadConsistencyDeclaration): void {
  const requested = typeof declaration === "string" ? declaration : declaration.class
  for (const node of nodes) {
    const options = config.targets.get(node.target)
    if (!options) throw new ConfigurationError(`Entity "${node.target.entity.name}" is not an include target of this route.`)
    const route = resolveReadConsistencyRoute(options.readConsistency, node.kind === "one-to-many" ? "list" : "detail")
    if (!(route.allow as readonly string[]).includes(requested)) {
      throw new ValidationError(`include ${node.path} is read from the same source as the root, but entity "${node.target.entity.name}" does not accept consistency=${requested}`)
    }
    if (typeof declaration !== "string" && declaration.class === "bounded-stale" && declaration.maxLagMs < (route.minLagMs ?? 0)) {
      throw new ValidationError(`include ${node.path} is read from the same source as the root, but entity "${node.target.entity.name}" requires maxLagMs of at least ${route.minLagMs}`)
    }
    assertIncludesAcceptConsistency(config, node.children, declaration)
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
}): Promise<{ readonly prepared: PreparedIncludes; readonly reader: CrudIncludeReader }> {
  if (args.consistency !== undefined) assertIncludesAcceptConsistency(args.config, args.plan.nodes, args.consistency)
  const reader = new CrudIncludeReader(args.config, args.request, args.context, args.persistence, args.consistency)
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
