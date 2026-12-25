import { ConfigurationError, ForbiddenError, ValidationError, type RequestContext } from "@xonava/core/domain"
import { LIVE_PROTOCOL } from "@xonava/core/live"

/** Who may open a live connection. The same on every host. */
export interface LiveUpgradePolicy {
  /**
   * The page origins that may connect, exactly as a browser sends them (`https://app.example.com`). A browser sends the user's
   * cookies with a cross-site socket request and no CORS check stops it, so this list is what does.
   */
  readonly allowedOrigins: readonly string[]
  /** Also admit a request without an `Origin`, which no browser sends: a mobile app or another server. Default false. */
  readonly allowMissingOrigin?: boolean
  /**
   * Resolves the caller, as for any other route: `resolveEndpointRequestContext({ request, routeKey, normalization })`. Called before
   * the connection is accepted and again at every recheck, with the same URL and headers, so it must not trust something that is
   * valid once. `request.signal` aborts at the time limit.
   */
  readonly resolveContext: (request: Request) => Promise<RequestContext>
}

/** The policy with its origins checked. */
export function validateUpgradePolicy(policy: LiveUpgradePolicy): ReadonlySet<string> {
  if (typeof policy.resolveContext !== "function") throw new ConfigurationError("Live connections refused: there is no resolveContext, so no caller could be identified. Fix: pass a function that resolves the request context.")
  if (!Array.isArray(policy.allowedOrigins)) throw new ConfigurationError("Live connections refused: allowedOrigins is missing. Fix: list the origins of your pages, or pass [] with allowMissingOrigin for clients that are not browsers.")
  for (const origin of policy.allowedOrigins as readonly string[]) {
    let exact: string | undefined
    try { exact = new URL(origin).origin } catch { /* refused below */ }
    if (exact !== origin || !/^https?:/.test(origin)) throw new ConfigurationError(`Live connections refused: "${origin}" is not an exact origin. Fix: write scheme and host, and the port if it is not the default one, without a path or wildcard: https://app.example.com.`)
  }
  return new Set(policy.allowedOrigins)
}

/** Refuses a socket request that must not even be looked up: checked before the caller is resolved. */
export function assertLiveUpgrade(request: Request, policy: LiveUpgradePolicy, origins: ReadonlySet<string>): void {
  const origin = request.headers.get("origin")
  if (origin === null ? policy.allowMissingOrigin !== true : !origins.has(origin)) throw new ForbiddenError("The origin may not open a live connection")
  if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new ValidationError("Expected a WebSocket request")
  // URLs are written to access logs and histories, so nothing that could be a credential is accepted there.
  if (request.url.includes("?")) throw new ValidationError("A live connection takes no query string")
  const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((name) => name.trim())
  if (!offered.includes(LIVE_PROTOCOL)) throw new ValidationError(`A live connection must offer the subprotocol ${LIVE_PROTOCOL}`)
}
