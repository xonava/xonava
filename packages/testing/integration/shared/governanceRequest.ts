import { createOperationServices } from "@xonava/core/operation"
import type { RequestContext } from "@xonava/core/domain"
import { encodeExecutionScopeId, freezeRequestContext } from "@xonava/core/domain"

const NOW = "2026-01-01T00:00:00.000Z"

export function governanceRequestContext(actorId: string, tenantId: string): RequestContext {
  const principal = { id: actorId, kind: "human" as const, authentication: { kind: "authenticated" as const, method: "session", authenticatedAt: NOW } }
  const identity = { actor: principal, subject: principal }
  const scope = { kind: "tenant", tenantId } as const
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

export const governanceEnvironment = (now: () => Date = () => new Date()) =>
  ({ runtimeCapabilities: { deferredExecution: false, cache: false }, services: createOperationServices({ clock: { now } }) })
