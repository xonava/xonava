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
  prepareIncludes,
  resolveIncludePlan,
  structuralScopeFor,
  type AuthorizedIncludeReader,
  type CompiledEntityDefinition,
  type IncludePlan,
  type IncludeReadRequest,
  type IncludeRoute,
  type PreparedIncludes,
  type RelationTargetDefinition,
} from "@xonava/core/entity"
import { guardPersistenceIo } from "@xonava/core/operation"
import { requestIo, systemIoClock } from "../requestIo"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import type { AbacBundle } from "../../server"
import type { CrudOptions, CrudShared, SelectableRow } from "./types"
import { withScopedPersistence, createShared, getRequestIp } from "./shared"

type AnyCompiled = CompiledEntityDefinition<any, any, any, any, any, any, any>
type AnyOptions = CrudOptions<any, any, any, any, any>

/** The entities an entity's include allowlists read, each with the handler options a direct read of it would use. */
export interface CrudIncludeConfig {
  readonly root: AnyCompiled
  readonly targets: ReadonlyMap<RelationTargetDefinition, AnyOptions>
}

function capabilityModeOf(options: AnyOptions): { enabled: boolean; key: string | undefined } {
  return options.policy.skipCapabilityCheck === true ? { enabled: false, key: undefined } : options.policy.customCapabilityKey ? { enabled: true, key: options.policy.customCapabilityKey } : { enabled: false, key: undefined }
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
  ) {}

  async authorize(target: RelationTargetDefinition): Promise<void> {
    if (this.access.has(target)) return
    const options = this.config.targets.get(target)
    if (!options) throw new ConfigurationError(`Entity "${target.entity.name}" is not an include target of this route.`)
    const routes = { list: options.routes?.list !== false, detail: options.routes?.detail !== false, create: false, update: false, delete: false }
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

/** Authorizes every include target before the root is read. A denied target fails the whole request. */
export async function prepareRequestedIncludes(args: {
  readonly config: CrudIncludeConfig
  readonly plan: IncludePlan
  readonly request: Request
  readonly context: RequestContext
  readonly persistence: PersistenceProvider
}): Promise<{ readonly prepared: PreparedIncludes; readonly reader: CrudIncludeReader }> {
  const reader = new CrudIncludeReader(args.config, args.request, args.context, args.persistence)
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
