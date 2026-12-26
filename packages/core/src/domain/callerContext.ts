import { encodeExecutionScopeId, type ExecutionScope } from "./executionScope"
import { assertIssuedApiKeyIdentity } from "./issuedApiKeyPrincipal"
import type { Principal } from "./principal"
import { ConfigurationError } from "./errors"
import { freezeRequestContext, type RequestContext } from "./requestContext"

/** Who calls a domain, and where, when no route of the framework admitted the call: a script, a job, another framework. */
export interface DirectCaller {
  readonly scope: ExecutionScope
  /** The person or program your own code has already verified. */
  readonly principal: Principal
  /** The one operation this context may run through `createOperation(...).run`. A domain's own methods do not need it. */
  readonly operationKey?: string
  /** Ties the records of one piece of work together. Default: a new one. */
  readonly correlationId?: string
  readonly signal?: AbortSignal
}

const FIELDS = new Set(["scope", "principal", "operationKey", "correlationId", "signal"])
const DIRECT_CALL = "xonava.direct-call"

/**
 * The request context of a caller given as plain values. It says who calls and in which scope and grants nothing: every domain
 * still asks its own `authorize`. A key principal must be the one `authenticate()` returned.
 */
export function createCallerContext(caller: DirectCaller, now: Date = new Date()): RequestContext {
  const unknown = Object.keys(caller).filter((key) => !FIELDS.has(key))
  if (unknown.length > 0) throw new ConfigurationError(`Unknown caller field: ${unknown.join(", ").slice(0, 100)}. Fix: pass scope and principal, and optionally ${[...FIELDS].slice(2).join(", ")}.`)
  const { scope, principal, operationKey = DIRECT_CALL, correlationId = crypto.randomUUID(), signal = new AbortController().signal } = caller
  const identity = { actor: principal, subject: principal }
  assertIssuedApiKeyIdentity(identity)
  const scopeId = encodeExecutionScopeId(scope)
  const at = now.toISOString()
  return freezeRequestContext({
    requestId: crypto.randomUUID(), correlationId, identity, scope, scopeId,
    authority: {
      identity, correlationId,
      grant: {
        grantId: crypto.randomUUID(), source: { kind: "authority", target: { scope, scopeId } }, target: { scope, scopeId },
        purpose: DIRECT_CALL, reason: "called without a framework route", issuedAt: at,
        // No policy admitted this call: the domain's own authorize decides, on every call.
        policy: { policyKey: DIRECT_CALL, policyVersion: 1, policyDigest: DIRECT_CALL, evaluatedAt: at, authorizationModel: "continuous" },
        delegationChain: [], impersonation: { kind: "none" },
      },
    },
    route: { routeKey: DIRECT_CALL, definitionVersion: 1, operationKey },
    signal,
  }, now)
}
