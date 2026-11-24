import { encodeExecutionScopeId, type DurableAuthorityProvenanceV1, type ExecutionScope, type Principal } from "@xonava/core/domain"
import { encodeScheduleAuthority, type JobExecutionScope } from "@xonava/core/execution"
import { createDurableExecutionAuthority, type CreateDurableExecutionAuthorityArgs, type DurableExecutionAuthorityV1, type ExecutionAuthorityCausation } from "@xonava/core/security"

const AT = "2026-01-01T00:00:00.000Z"

export function principal(id: string, kind: Principal["kind"] = "human"): Principal {
  return { id, kind, authentication: { kind: "authenticated", method: "test", authenticatedAt: AT } }
}

/** A valid durable provenance for `scope`, built the way a host builds one for work that has no request. */
export function provenanceFor(scope: ExecutionScope, actorId: string): DurableAuthorityProvenanceV1 {
  const actor = principal(actorId)
  return {
    format: "framework.authority-provenance", formatVersion: 1, actor, subject: actor,
    source: { kind: "route", routeKey: "test.route" },
    target: { scope, scopeId: encodeExecutionScopeId(scope) },
    grantId: `grant-${actorId}`, purpose: "test", reason: "test", delegationChain: [],
    policy: { policyKey: "p1", policyVersion: 1, policyDigest: "d1", evaluatedAt: AT, authorizationModel: "snapshot" },
    issuedAt: AT, correlationId: `corr-${actorId}`,
  }
}

export interface AuthorityOptions {
  readonly actorId?: string
  readonly definitionVersion?: number
  readonly definitionVersionRule?: CreateDurableExecutionAuthorityArgs["definitionVersionRule"]
  readonly revalidation?: CreateDurableExecutionAuthorityArgs["revalidation"]
  readonly causation?: ExecutionAuthorityCausation
  readonly basis?: CreateDurableExecutionAuthorityArgs["basis"]
}

/** An issued authority for work in `scope` (default definition version 1; `at-least` so a registered upcast may run it). */
export function authorityFor(scope: ExecutionScope, options: AuthorityOptions = {}): DurableExecutionAuthorityV1 {
  return createDurableExecutionAuthority({
    from: { provenance: provenanceFor(scope, options.actorId ?? "integration-actor") },
    scope,
    causation: options.causation ?? { kind: "operation", operationId: "integration-op", operationKey: "integration.op" },
    basis: options.basis ?? { kind: "grant" },
    definitionVersion: options.definitionVersion ?? 1,
    definitionVersionRule: options.definitionVersionRule ?? "at-least",
    ...(options.revalidation ? { revalidation: options.revalidation } : {}),
    now: new Date("2026-02-01T00:00:00.000Z"),
  })
}

/** The text a host stores in a schedule's `authority` column for work in `scope` (the schedule create path's gate). */
export function scheduleAuthorityFor(scope: JobExecutionScope, options: AuthorityOptions = {}): string {
  return encodeScheduleAuthority(authorityFor(scope, options), { executionScope: scope, jobVersion: options.definitionVersion ?? 1 })!
}
