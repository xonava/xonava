import { encodeExecutionScopeId } from "../../domain/executionScope"
import type { Principal } from "../../domain/principal"
import { freezeRequestContext, type RequestContext } from "../../domain/requestContext"
import { createOperationServices } from "../../operation/operationServices"

const NOW = "2026-01-01T00:00:00.000Z"

export function context(actorId: string, options: { tenantId?: string; platform?: boolean } = {}): RequestContext {
  const principal: Principal = { id: actorId, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: NOW } }
  const identity = { actor: principal, subject: principal }
  const scope = options.platform ? ({ kind: "platform", platformKey: "p" } as const) : ({ kind: "tenant", tenantId: options.tenantId ?? "t1" } as const)
  const scopeId = encodeExecutionScopeId(scope)
  return freezeRequestContext({
    requestId: "request-1", correlationId: "correlation-1", identity, scope, scopeId,
    authority: {
      identity, correlationId: "correlation-1",
      grant: { grantId: "grant-1", source: { kind: "route", routeKey: "governance" }, target: { scope, scopeId }, purpose: "test", reason: "test", issuedAt: NOW, policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: NOW, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } },
    },
    route: { routeKey: "governance", operationKey: "governance", definitionVersion: 1 },
    signal: new AbortController().signal,
  }, new Date(NOW))
}

export function environment(backing: { auditSinkFactory: unknown }, now: () => Date = () => new Date(NOW)) {
  return { runtimeCapabilities: { deferredExecution: false, cache: false }, auditSinkFactory: backing.auditSinkFactory as never, services: createOperationServices({ clock: { now } }) }
}
