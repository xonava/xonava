import { ConfigurationError, ForbiddenError, UnauthorizedError, assertVerifiedAbacBundle, type RequestContext } from "@xonava/core/domain"
import type { CacheAdapter } from "@xonava/core/cache"
import { enforceRateLimit, type RateLimitConfig, type RateLimitFailureMode, type RateLimitStore } from "@xonava/core/rate-limit"
import { CacheBackedRateLimitStore } from "../cache"
import type { AbacBundle, FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { authorizeFrameworkModule, normalizeCrudRequest } from "./crudHandlers/shared"
import { boundRateLimitKeyMaterial } from "./idempotency"
import type { resolveRequestMetadata } from "./requestBody"
import { requestIo } from "./requestIo"

/** The rate limit of a hand-declared endpoint. */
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
  /** The request will clear cached answers, so it is refused before any work when no cache is available. */
  readonly clearsCache: boolean
  readonly getCacheAdapter?: (() => Promise<CacheAdapter>) | undefined
  readonly rateLimit?: EndpointRateLimit | undefined
  readonly getRateLimitStore?: (() => Promise<RateLimitStore>) | undefined
  /** Names the counter, after the scope and before the caller. Two endpoints share a counter only when they share this. */
  readonly rateLimitName: string
}

export interface AdmittedRequest {
  readonly context: RequestContext
  readonly bundle: AbacBundle
  /** Resolved only when the request needs it: to clear cached answers, or to count a best-effort rate limit. */
  readonly cacheAdapter: CacheAdapter | null
}

/**
 * Decides whether a request to a custom endpoint may run, in one fixed order: session and scope, `afterSession`, anonymous callers,
 * the permission bundle, module and action, rate limit. The custom write and read handlers both start here. It throws the first
 * refusal and has done no application work by then.
 */
export async function admitRequest(args: AdmitRequestArgs): Promise<AdmittedRequest> {
  const { deps, moduleKey, action, request, metadata, rateLimit } = args
  const context = await normalizeCrudRequest({
    request,
    routeKey: args.routeKey,
    normalization: args.normalization,
    requestId: metadata.requestId,
    correlationId: metadata.correlationId,
    ...(args.pathParameters === undefined ? {} : { pathParameters: args.pathParameters }),
    metadata: { requestId: metadata.requestId, ipAddress: metadata.ipAddress, userAgent: metadata.userAgent },
  })
  if (args.afterSession) await args.afterSession()
  if (context.identity.actor.kind === "anonymous") throw new UnauthorizedError()

  const bundle = await deps.resolveAbacBundle({ moduleKey, context })
  if (!bundle) throw new ForbiddenError("ABAC authorization bundle unavailable")
  assertVerifiedAbacBundle(bundle)
  authorizeFrameworkModule({ deps, moduleKey, action, ...(args.capabilityKey !== undefined ? { capabilityKey: args.capabilityKey } : {}), context, bundle })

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
      ? args.getRateLimitStore ? await args.getRateLimitStore() : null
      : new CacheBackedRateLimitStore(cacheAdapter!)
    if (!store) throw new ConfigurationError(`Atomic rate limit for "${moduleKey}" requires an atomic rate-limit store`)
    const customKey = rateLimit.key?.(request, context)
    const customMaterial = customKey !== undefined ? await boundRateLimitKeyMaterial(customKey) : undefined
    // Always namespaced, so a custom key cannot collide across endpoints; the bounded custom segment is last.
    await enforceRateLimit({
      store,
      key: `${context.scopeId}:${args.rateLimitName}:${customMaterial ?? `${context.identity.actor.id}:${metadata.ipAddress}`}`,
      config: rateLimit.config,
      consistency,
      ...(rateLimit.failureMode !== undefined ? { failureMode: rateLimit.failureMode } : {}),
      io: requestIo(context),
    })
  }
  return { context, bundle, cacheAdapter }
}
