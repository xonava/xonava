import { encodeExecutionScopeId, type ExecutionScope } from "@xonava/core/domain"
import type { JobExecutionScope, NewSchedule } from "@xonava/core/execution"
import { createDurableExecutionAuthority, type DurableExecutionAuthorityV1 } from "@xonava/core/security"

export const CREATED_AT = new Date("2031-01-01T00:00:00.000Z")
export const tenantScope: JobExecutionScope = { kind: "tenant", tenantId: "t1" }

/** An authority core issued for `scope` held by `actorId`, as the creating operation's `captureExecutionAuthority` would. */
export function issuedAuthority(scope: ExecutionScope = tenantScope, actorId = "alice", definitionVersion = 1): DurableExecutionAuthorityV1 {
  const actor = { id: actorId, kind: "human", authentication: { kind: "authenticated", method: "t", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as const
  return createDurableExecutionAuthority({
    from: { provenance: { format: "framework.authority-provenance", formatVersion: 1, actor, subject: actor, source: { kind: "route", routeKey: "r" }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, grantId: "g", purpose: "p", reason: "r", delegationChain: [], policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-01-01T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-01-01T00:00:00.000Z", correlationId: "c" } },
    scope, causation: { kind: "operation", operationId: "op" }, basis: { kind: "grant" }, definitionVersion, now: new Date("2026-02-01T00:00:00.000Z"),
  })
}

export function newSchedule(over: Partial<NewSchedule> = {}): NewSchedule {
  return { id: "nightly", executionScope: tenantScope, jobType: "report", jobVersion: 1, payload: { b: 2, a: 1 }, cronExpression: "0 * * * *", timezone: "UTC", ...over }
}

export const tenantRequester = { scope: "tenant", tenantId: "t1", actorId: "alice" } as const
