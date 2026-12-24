import { encodeExecutionScopeId, freezeRequestContext, type ExecutionIdentity, type ExecutionScope } from "@xonava/core/domain"
import { createMachineIdentity } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"
import { memoryStore } from "../../../../core/src/machine-identity/__tests__/harness"
import { trustedSession } from "./canonicalRequest"

/** The session of a real API key of `scope` whose only scope is an unrelated read. */
export async function unrelatedKeySession(scope: ExecutionScope) {
  const machineIdentity = createMachineIdentity({
    store: memoryStore().store,
    environment: { runtimeCapabilities: { deferredExecution: false, cache: false }, services: createOperationServices() },
    authorize: () => true,
    scopes: { operations: [], entities: { unrelated: ["read"] } },
  })
  const { identity } = trustedSession(scope) as { identity: ExecutionIdentity }
  const scopeId = encodeExecutionScopeId(scope)
  const now = new Date().toISOString()
  const request = freezeRequestContext({
    requestId: "r", correlationId: "c", identity, scope, scopeId,
    authority: { identity, correlationId: "c", grant: { grantId: "g", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "p", reason: "t", issuedAt: now, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: now, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: "r", operationKey: "r", definitionVersion: 1 }, signal: new AbortController().signal,
  })
  const account = await machineIdentity.createAccount(request, { name: "svc", owner: "o" })
  const issued = await machineIdentity.createKey(request, { accountId: account.id, scopes: ["entity:unrelated:read"], idempotencyKey: "k-1" })
  const authenticated = await machineIdentity.authenticate(issued.secret!.reveal())
  return { identity: authenticated.identity, scope: authenticated.scope }
}
