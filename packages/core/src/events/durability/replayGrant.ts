import { ConfigurationError, ForbiddenError } from "../../domain/errors"
import { encodeExecutionScopeId } from "../../domain/executionScope"
import type { DurableAuthorityProvenanceV1 } from "../../domain/authority"
import type { Principal } from "../../domain/principal"
import { isAuthorizedExecutionPlan, type AuthorizedExecutionPlan } from "../../security/authorizedExecutionPlan"
import type { InboxKey } from "./inbox"

// Only grants issued by `issueReplayGrant` are registered here, so a
// structurally identical object (literal, spread, JSON round trip, cast or
// prototype-derived) is never accepted by `assertReplayGrant`.
const issuedReplayGrants = new WeakSet<object>()
// Grants already presented to `assertReplayAuthorization`; only used to word the refusal.
const consumedReplayGrants = new WeakSet<object>()

/** Opaque proof, issued by core, that replaying one inbox key was authorized by an issued plan. */
export interface ReplayGrant {
  readonly kind: "framework.replay-grant"
  readonly key: Readonly<InboxKey>
  readonly plan: AuthorizedExecutionPlan
}

const sameKey = (a: InboxKey, b: InboxKey): boolean => a.consumerKey === b.consumerKey && a.messageId === b.messageId && a.scopeId === b.scopeId

/**
 * Issues a frozen grant to replay `target`. `plan` must be a mutation plan
 * created by `createAuthorizedExecutionPlan` for the same execution scope as
 * the key. The grant is bound to the exact inbox key and to the plan's
 * identity, and it authorizes one replay: presenting it to
 * `assertReplayAuthorization` consumes it, whether or not the replay then
 * succeeds. Issue a new grant from a new authorization decision to replay again.
 */
export function issueReplayGrant(plan: AuthorizedExecutionPlan, target: InboxKey): ReplayGrant {
  if (!isAuthorizedExecutionPlan(plan)) throw new ConfigurationError("Replay grant requires an authorized execution plan")
  if (plan.operationKind !== "mutation") throw new ConfigurationError("Replay grant requires a mutation authorization plan")
  if (!target || typeof target.consumerKey !== "string" || typeof target.messageId !== "string" || typeof target.scopeId !== "string") {
    throw new ConfigurationError("Replay grant requires an inbox key")
  }
  if (target.scopeId !== encodeExecutionScopeId(plan.scope)) throw new ForbiddenError("Replay grant plan scope does not match the inbox record scope")
  const grant: ReplayGrant = Object.freeze({
    kind: "framework.replay-grant" as const,
    key: Object.freeze({ consumerKey: target.consumerKey, messageId: target.messageId, scopeId: target.scopeId }),
    plan,
  })
  issuedReplayGrants.add(grant)
  return grant
}

/**
 * Checks, without consuming it, that `grant` was issued by `issueReplayGrant`, is still unused, and is bound to `key`.
 * Stores gate a replay with `assertReplayAuthorization`, which also binds the requester and consumes the grant.
 */
export function assertReplayGrant(grant: unknown, key: InboxKey): asserts grant is ReplayGrant {
  if (typeof grant === "object" && grant !== null && consumedReplayGrants.has(grant)) {
    throw new ForbiddenError("Replay grant was already used: a grant authorizes one replay, issue a new one")
  }
  if (typeof grant !== "object" || grant === null || !issuedReplayGrants.has(grant) || !Object.isFrozen(grant)) {
    throw new ForbiddenError("Replay requires a grant issued by issueReplayGrant")
  }
  if (!sameKey((grant as ReplayGrant).key, key)) throw new ForbiddenError("Replay grant is bound to a different inbox record")
}

const samePrincipal = (a: Principal | undefined, b: Principal | undefined): boolean => a !== undefined && b !== undefined && a.id === b.id && a.kind === b.kind

/**
 * Shared adapter gate: a request is accepted only with a grant issued by `issueReplayGrant`; anything else, including a
 * request without a grant, fails closed.
 *
 * The grant must be bound to `key`, and the replay's `requestedBy` must be the identity the grant's plan was authorized
 * for, so one operator's grant cannot be recorded against another. The grant is consumed: a second replay needs a new grant.
 */
export function assertReplayAuthorization(request: { readonly grant?: ReplayGrant; readonly requestedBy?: DurableAuthorityProvenanceV1 }, key: InboxKey): void {
  if (request.grant !== undefined) {
    assertReplayGrant(request.grant, key)
    const { identity } = request.grant.plan
    if (!samePrincipal(request.requestedBy?.actor, identity.actor) || !samePrincipal(request.requestedBy?.subject, identity.subject)) {
      throw new ForbiddenError("Replay grant was issued for a different requester")
    }
    issuedReplayGrants.delete(request.grant)
    consumedReplayGrants.add(request.grant)
    return
  }
  throw new ConfigurationError("Replay requires a grant issued by issueReplayGrant")
}
