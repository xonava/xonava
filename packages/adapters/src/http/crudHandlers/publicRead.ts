import {
  ConfigurationError,
  ForbiddenError,
  assertVerifiedAbacBundle,
  createAbacBundle,
  policiesForAction,
  type AbacPolicy,
} from "@xonava/core/domain"
import { publicReadPolicyScope, resolveReadConsistencyRoute, type EntityPublicReadConfig, type EntityReadConsistencyConfig, type PublicReadRoute, type ResolvedReadConsistencyRoute } from "@xonava/core/entity"
import type { AbacBundle, FrameworkRequestNormalization } from "../../server"
import { fingerprintJson } from "../idempotency"
import type { CrudOptions } from "./types"

/**
 * What a public read of one route runs under: the verified ABAC bundle of the declared policies (built by the framework's own
 * bundle factory with an anonymous context), the projection, and the cache partition that binds both. Built once per declared
 * route and shared, never taken from a request.
 */
export interface PublicReadAccess {
  readonly route: PublicReadRoute
  readonly bundle: AbacBundle
  /** The explicit projection, in the entity's declaration order. */
  readonly fields: readonly string[]
  readonly fieldSet: ReadonlySet<string>
  /** Identifies the policies and the projection: a response cached under it can only be served under the same ones. */
  readonly partition: string
}

const FORBIDDEN = "This operation is not permitted"
const builds = new WeakMap<object, Map<PublicReadRoute, Promise<PublicReadAccess>>>()

/** Whether the route binding the handler was built with is compiled `public`. */
export function isPublicRouteBinding(normalization: FrameworkRequestNormalization, route: string): boolean {
  return Object.hasOwn(normalization.routeBindings, route) && normalization.routeBindings[route as keyof typeof normalization.routeBindings]?.exposure === "public"
}

/**
 * Definition-time checks of a CRUD route bound to a public route: the entity declares the read, the client identity a rate limit
 * is keyed on can be derived, the route is limited, and the route resolves its scope the way the entity is scoped. Anything the
 * route could not enforce is refused when the handlers are built.
 */
export function assertPublicReadRoute(options: Pick<CrudOptions<any, any, any, any, any>, "moduleKey" | "publicRead" | "adapterDeps" | "rateLimit" | "policy" | "entityScope" | "requestNormalization" | "crud">, route: PublicReadRoute): void {
  const where = `CRUD route "${route}" of "${options.moduleKey}" is bound to a public route`
  if (options.publicRead?.[route] === undefined) {
    throw new ConfigurationError(`${where}, but the entity declares no public ${route} read (publicRead.${route}); only a route whose entity declares an anonymous read policy, projection and query limits can be public. Fix: declare publicRead.${route} on the entity, or bind this route to a non-public exposure.`)
  }
  if (options.policy.skipCapabilityCheck !== true) throw new ConfigurationError(`${where}, but the entity is gated by a capability key, which an anonymous caller cannot hold. Fix: set skipCapabilityCheck on the entity policy, or do not expose this route publicly.`)
  if (typeof options.adapterDeps.resolveClientIp !== "function") {
    throw new ConfigurationError(`${where}, but no resolveClientIp is configured: the anonymous rate-limit key is the client identity, and without a trusted way to derive it the route cannot be limited. Fix: pass adapterDeps.resolveClientIp that derives the client identity from a trusted source.`)
  }
  if (options.rateLimit?.[route] === undefined) throw new ConfigurationError(`${where}, but the entity declares no rateLimit.${route}, so anonymous callers would be unlimited. Fix: declare rateLimit.${route} on the entity.`)
  const binding = options.requestNormalization.routeBindings[route]!
  if (binding.scopeResolution.kind !== "resolver") throw new ConfigurationError(`${where}, but it does not resolve its scope: a public route takes its scope from a compiled resolver, never from a caller. Fix: bind the route with a compiled scope resolver.`)
  const kind = options.entityScope?.kind
  if (kind === undefined || kind === "system") throw new ConfigurationError(`${where}, but the entity scope "${String(kind)}" cannot be read publicly, because there is no single scope to read from. Fix: give the entity a tenant, organization or other non-system scope, or do not expose it publicly.`)
  const targets = binding.scopeResolution.allowedTargetKinds
  if (targets.length !== 1 || targets[0] !== kind) {
    throw new ConfigurationError(`${where}, but it may resolve a ${targets.join(" or ")} scope and the entity is ${kind}-scoped; a public route of a ${kind}-scoped entity must resolve exactly a ${kind} scope. Fix: restrict the route binding scope resolution to the ${kind} scope.`)
  }
  if (!binding.anonymousPrincipal.allowed || binding.anonymousPrincipal.principal.kind !== "anonymous") throw new ConfigurationError(`${where}, but it has no anonymous principal, so no caller could be identified. Fix: allow the anonymous principal on the route binding.`)
  const hooks = options.crud?.[route]
  if (hooks !== undefined && ((hooks as { projectResult?: unknown }).projectResult !== undefined || (hooks as { transformQuery?: unknown }).transformQuery !== undefined)) {
    throw new ConfigurationError(`${where}, but the entity declares a ${route} hook; a public read runs none, so the hook would be silently skipped. Fix: remove the ${route} projectResult and transformQuery hooks, or do not expose the route publicly.`)
  }
}

/**
 * The verified bundle and projection of a declared public read. Built with the framework's own factory and an anonymous
 * context (no user, role, branch, department or tenant of a caller); it is deny by default, and a build that yields no `read`
 * policy is refused. Absent declaration: refused.
 */
export function resolvePublicReadAccess(options: Pick<CrudOptions<any, any, any, any, any>, "moduleKey" | "publicRead" | "entityScope">, route: PublicReadRoute): Promise<PublicReadAccess> {
  const declared = options.publicRead
  const config = declared?.[route]
  if (declared === undefined || config === undefined || options.entityScope === undefined) return Promise.reject(new ForbiddenError(FORBIDDEN))
  const key = declared as object
  const forRoute = builds.get(key) ?? new Map<PublicReadRoute, Promise<PublicReadAccess>>()
  builds.set(key, forRoute)
  const existing = forRoute.get(route)
  if (existing) return existing
  const { mode } = publicReadPolicyScope(options.entityScope)
  const built = (async (): Promise<PublicReadAccess> => {
    const bundle = await createAbacBundle({
      provider: { resolve: () => Promise.resolve(config.policies as AbacPolicy[]) },
      mode,
      moduleKey: options.moduleKey,
      context: {},
      catalog: declared.catalog,
    })
    assertVerifiedAbacBundle(bundle)
    if (bundle.policies.length !== config.policies.length || policiesForAction(bundle, "read").length !== config.policies.length) {
      throw new ConfigurationError(`The public ${route} policies of "${options.moduleKey}" did not all compile to read policies, so some would never apply. Fix: declare only allow policies for the read action in publicRead.${route}.policies.`)
    }
    const fields = Object.freeze([...config.fields])
    const projection = await fingerprintJson({ route, fields: [...fields].sort() })
    return Object.freeze({ route, bundle, fields, fieldSet: new Set(fields), partition: `public:${bundle.securityDigest}:${projection}` })
  })()
  forRoute.set(route, built)
  // A failed build is not remembered: the next request builds again and fails the same way, closed.
  built.catch(() => { if (forRoute.get(route) === built) forRoute.delete(route) })
  return built
}

/** A row reduced to the public projection: nothing outside it survives, whatever produced the row. */
export function pickPublicFields<TRow extends Record<string, unknown>>(row: TRow, access: PublicReadAccess): TRow {
  const picked: Record<string, unknown> = {}
  for (const field of access.fields) if (Object.hasOwn(row, field)) picked[field] = row[field]
  return picked as TRow
}

/**
 * The consistency policy of a read route. A public route accepts a `consistency` class only when the entity declares one for the
 * route: the default (every class, `strong` included) would let an anonymous caller choose to read the primary.
 */
export function readConsistencyRouteFor(config: EntityReadConsistencyConfig | undefined, route: PublicReadRoute, isPublic: boolean): ResolvedReadConsistencyRoute {
  if (isPublic && config?.[route] === undefined) return Object.freeze({ allow: Object.freeze([]), fallbackToPrimary: false })
  return resolveReadConsistencyRoute(config, route)
}

export type { EntityPublicReadConfig }
