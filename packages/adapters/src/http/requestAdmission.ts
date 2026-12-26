import { ConfigurationError, ForbiddenError, UnauthorizedError, type RequestContext } from "@xonava/core/domain"
import type { CacheAdapter } from "@xonava/core/cache"
import { enforceRateLimit, type RateLimitConfig, type RateLimitFailureMode } from "@xonava/core/rate-limit"
import { CacheBackedRateLimitStore } from "../cache"
import type { AbacBundle, FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import type { PublicReadAccess } from "./crudHandlers/publicRead"
import { authorizeFrameworkModule, authorizePublicRead, normalizeCrudRequest, resolveVerifiedBundle } from "./crudHandlers/shared"
import { boundRateLimitKeyMaterial } from "./idempotency"
import type { resolveRequestMetadata } from "./requestBody"
import { requestIo } from "./requestIo"
import type { RouteGates } from "./routeGates"

/** The rate limit of one route. */
export interface EndpointRateLimit {
  readonly config: RateLimitConfig
  readonly consistency?: "atomic" | "best-effort"
  readonly failureMode?: RateLimitFailureMode
  readonly key?: (request: Request, context: RequestContext) => string
}

export interface AdmitRequestArgs {
  readonly deps: FrameworkAdapterDeps
  readonly normalization: FrameworkRequestNormalization
  readonly routeKey: string
  readonly moduleKey: string
  readonly action: string
  readonly capabilityKey?: string | undefined
  readonly request: Request
  readonly metadata: ReturnType<typeof resolveRequestMetadata>
  readonly pathParameters?: Readonly<Record<string, string>> | undefined
  /** Runs when the session and scope are known and before the caller is judged: the CSRF check of a write. */
  readonly afterSession?: () => Promise<void>
  /** What the handler was built for. A request that arrives on a binding of the other exposure is refused. */
  readonly publicRoute?: boolean
  /** Present on a public route: the policies and the projection anonymous callers read under. */
  readonly publicRead?: (() => Promise<PublicReadAccess>) | undefined
  /** The request will clear cached answers, so it is refused before any work when no cache is available. */
  readonly clearsCache: boolean
  readonly getCacheAdapter?: (() => Promise<CacheAdapter>) | undefined
  readonly rateLimit?: EndpointRateLimit | undefined
  /** Names the counter, after the scope and before the caller. Two routes share a counter only when they share this. */
  readonly rateLimitName: string
  readonly gates?: RouteGates | undefined
  /**
   * The idempotency key a retry of this request repeats, for its quota. `"later"`: the key follows from the body, which is read after
   * admission, so the caller uses `gates.useQuota` itself as soon as the key is known.
   */
  readonly quotaKey?: "later" | ((context: RequestContext) => string | undefined)
}

export interface AdmittedRequest {
  readonly context: RequestContext
  readonly bundle: AbacBundle
  readonly publicAccess: PublicReadAccess | undefined
  /** Resolved only when the request needs it: to clear cached answers, or to count a best-effort rate limit. */
  readonly cacheAdapter: CacheAdapter | null
}

/**
 * Decides whether a request may run. Every route starts here, generated or declared, read or write, after its path and query are
 * checked. One fixed order: session and scope, `afterSession`, anonymous callers, module and action, flag, rate limit, quota. It
 * throws the first refusal and has done no application work by then.
 */
export async function admitRequest(args: AdmitRequestArgs): Promise<AdmittedRequest> {
  const { deps, moduleKey, action, request, metadata, rateLimit, gates } = args
  const context = await normalizeCrudRequest({
    request,
    routeKey: args.routeKey,
    normalization: args.normalization,
    ...(args.publicRoute === undefined ? {} : { expectPublic: args.publicRoute }),
    requestId: metadata.requestId,
    correlationId: metadata.correlationId,
    ...(args.pathParameters === undefined ? {} : { pathParameters: args.pathParameters }),
    metadata: { requestId: metadata.requestId, ipAddress: metadata.ipAddress, userAgent: metadata.userAgent },
  })
  if (args.afterSession) await args.afterSession()

  const publicAccess = await args.publicRead?.()
  const anonymous = context.identity.actor.kind === "anonymous"
  let bundle: AbacBundle
  if (publicAccess) bundle = authorizePublicRead({ deps, moduleKey, context, publicAccess })
  else {
    if (anonymous) throw new UnauthorizedError()
    bundle = await resolveVerifiedBundle(deps, moduleKey, context)
    authorizeFrameworkModule({ deps, moduleKey, action, ...(args.capabilityKey !== undefined ? { capabilityKey: args.capabilityKey } : {}), context, bundle })
  }

  if (gates?.checkFlag) await gates.checkFlag(context)

  const consistency = rateLimit?.consistency ?? rateLimit?.config.consistency ?? "atomic"
  const needsCache = args.clearsCache || (rateLimit !== undefined && consistency !== "atomic")
  const cacheAdapter = needsCache && args.getCacheAdapter ? await args.getCacheAdapter() : null
  if (args.clearsCache && !cacheAdapter) throw new ConfigurationError(`Cache invalidation for "${moduleKey}" requires an available cache adapter`)

  if (rateLimit) {
    if (consistency !== "atomic" && !cacheAdapter) {
      throw new ConfigurationError(
        `Rate limit configured for "${moduleKey}" but no cache adapter is available, so the limit could not be counted. Fix: pass a cache adapter provider, or remove the rate limit.`,
      )
    }
    const store = consistency === "atomic"
      ? deps.getRateLimitStore ? await deps.getRateLimitStore() : null
      : new CacheBackedRateLimitStore(cacheAdapter!)
    if (!store) throw new ConfigurationError(`Atomic rate limit for "${moduleKey}" requires an atomic rate-limit store`)
    // With no client identity every anonymous caller would share one counter: refuse instead of limiting everyone together.
    if (anonymous && metadata.ipAddress === "unknown") throw new ForbiddenError("The client could not be identified")
    const customKey = rateLimit.key?.(request, context)
    const customMaterial = customKey !== undefined ? await boundRateLimitKeyMaterial(customKey) : undefined
    const { actor } = context.identity
    // Always namespaced, so a custom key cannot collide across endpoints; the bounded custom segment is last.
    await enforceRateLimit({
      store,
      key: `${context.scopeId}:${args.rateLimitName}:${customMaterial ?? `${actor.kind}:${actor.id}:${metadata.ipAddress}`}`,
      config: rateLimit.config,
      consistency,
      ...(rateLimit.failureMode !== undefined ? { failureMode: rateLimit.failureMode } : {}),
      io: requestIo(context),
    })
  } else if (anonymous) {
    // Refused when the handler is built. This is the backstop.
    throw new ConfigurationError(`Public route "${args.routeKey}" of "${moduleKey}" has no rate limit, so anonymous callers would be unlimited. Fix: declare rateLimit.${args.routeKey} on the entity.`)
  }

  if (gates?.useQuota && args.quotaKey !== "later") await gates.useQuota(context, args.quotaKey?.(context))
  return { context, bundle, publicAccess, cacheAdapter }
}
