import { encodeExecutionScopeId, type DurableAuthorityProvenanceV1, type ExecutionScope, type Principal } from "../../domain"
import {
  createDurableExecutionAuthority,
  resolveRunAuthority,
  type DurableExecutionAuthorityV1,
  type ExecutionAuthorityContext,
  type CreateDurableExecutionAuthorityArgs,
  type ExecutionAuthorityCausation,
} from "../../security/durableExecutionAuthority"

const AT = "2026-01-01T00:00:00.000Z"

export function testPrincipal(id = "user-1", kind: Principal["kind"] = "human"): Principal {
  return { id, kind, authentication: { kind: "authenticated", method: "test", authenticatedAt: AT } }
}

/** A valid durable provenance for `scope` (the host-built form; never caller input). */
export function testProvenance(scope: ExecutionScope, actorId = "user-1"): DurableAuthorityProvenanceV1 {
  const actor = testPrincipal(actorId)
  return {
    format: "framework.authority-provenance",
    formatVersion: 1,
    actor,
    subject: actor,
    source: { kind: "route", routeKey: "test.route" },
    target: { scope, scopeId: encodeExecutionScopeId(scope) },
    grantId: "grant-1",
    purpose: "test",
    reason: "test",
    delegationChain: [],
    policy: { policyKey: "p1", policyVersion: 1, policyDigest: "d1", evaluatedAt: AT, authorizationModel: "snapshot" },
    issuedAt: AT,
    correlationId: "corr-1",
  }
}

export interface TestAuthorityOptions {
  readonly actorId?: string
  readonly definitionVersion?: number
  readonly causation?: ExecutionAuthorityCausation
  readonly basis?: CreateDurableExecutionAuthorityArgs["basis"]
  readonly revalidation?: CreateDurableExecutionAuthorityArgs["revalidation"]
  readonly definitionVersionRule?: CreateDurableExecutionAuthorityArgs["definitionVersionRule"]
  readonly provenanceScope?: ExecutionScope
}

/** An issued authority for work in `scope` at `definitionVersion` (default 1). */
export function testAuthority(scope: ExecutionScope, options: TestAuthorityOptions = {}): DurableExecutionAuthorityV1 {
  return createDurableExecutionAuthority({
    from: { provenance: testProvenance(options.provenanceScope ?? scope, options.actorId) },
    scope,
    causation: options.causation ?? { kind: "operation", operationId: "op-1", operationKey: "test.op" },
    basis: options.basis ?? { kind: "grant" },
    definitionVersion: options.definitionVersion ?? 1,
    definitionVersionRule: options.definitionVersionRule ?? "at-least",
    ...(options.revalidation ? { revalidation: options.revalidation } : {}),
    now: new Date("2026-02-01T00:00:00.000Z"),
  })
}

/** Gives a stored-job fixture the authority its own scope and version call for, unless it already sets one (null means none). */
export function withTestAuthority<T extends { readonly executionScope: ExecutionScope; readonly jobVersion: number; authority?: DurableExecutionAuthorityV1 | null | undefined }>(job: T): T {
  return job.authority === undefined ? { ...job, authority: testAuthority(job.executionScope, { definitionVersion: job.jobVersion }) } : job
}

/** The run context a worker derives for `scope`, for tests that build a job execution context by hand. */
export function testRunAuthority(scope: ExecutionScope, definitionVersion = 1): ExecutionAuthorityContext {
  return resolveRunAuthority({
    stored: null,
    recordScope: scope,
    recordDefinitionVersion: definitionVersion,
    runDefinitionVersion: definitionVersion,
    legacy: { mode: "system-identity", identityId: "test-system" },
    now: () => new Date("2026-02-01T00:00:00.000Z"),
  })
}
