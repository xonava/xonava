import type { RequestContext } from "@xonava/core/domain"
import type { FrameworkAdapterDeps } from "../server"

type Resolve = FrameworkAdapterDeps["resolveAbacBundle"]
type Resolved = ReturnType<Resolve>

/**
 * Bundles resolved so far for each request: request context, then resolver, then module key. A context is one request, so
 * nothing outlives it; the resolver is part of the key so two dependency sets sharing a context never see each other's bundle.
 */
const resolved = new WeakMap<RequestContext, Map<Resolve, Map<string, Resolved>>>()
const wrapped = new WeakMap<FrameworkAdapterDeps, FrameworkAdapterDeps>()

/**
 * Makes one request resolve one ABAC bundle per module. The CRUD handlers ask for the bundle several times a request (the
 * access check, the scope, the write authorizer, every include); each ask after the first returns the first answer, so the
 * policy fetch and the bundle build run once, and never again inside the write transaction that follows the first ask.
 *
 * A failed resolution is not remembered, and the result is the host's verified bundle itself (deep-frozen), so a request
 * sees exactly the bundle the host returned. The answer is shared only within one request context; the response read back
 * after a commit starts a new resolution (see {@link forgetRequestAbacBundles}), because the write may have changed policies.
 */
export function withRequestScopedAbacBundle(deps: FrameworkAdapterDeps): FrameworkAdapterDeps {
  const existing = wrapped.get(deps)
  if (existing) return existing
  const resolve: Resolve = (args) => {
    const context = args.context
    if (typeof context !== "object" || context === null) return deps.resolveAbacBundle(args)
    let byResolver = resolved.get(context)
    if (!byResolver) resolved.set(context, byResolver = new Map())
    let byModule = byResolver.get(resolve)
    if (!byModule) byResolver.set(resolve, byModule = new Map())
    const known = byModule.get(args.moduleKey)
    if (known) return known
    const pending = deps.resolveAbacBundle(args)
    byModule.set(args.moduleKey, pending)
    pending.catch(() => { if (byModule.get(args.moduleKey) === pending) byModule.delete(args.moduleKey) })
    return pending
  }
  // Same prototype and the same own properties, so every check on the dependencies (such as the obsolete-key refusal) sees what it saw before.
  const result = Object.create(Object.getPrototypeOf(deps) as object | null, { ...Object.getOwnPropertyDescriptors(deps), resolveAbacBundle: { enumerable: true, value: resolve } }) as FrameworkAdapterDeps
  wrapped.set(deps, result)
  return result
}

/** Drops what the request resolved, so the next resolution asks the host again (used after a write commits). */
export function forgetRequestAbacBundles(context: RequestContext): void {
  resolved.delete(context)
}
