import { ConfigurationError } from "../../domain"
import { isAuthorizedExecutionPlan, type AuthorizedExecutionPlan } from "../../security/authorizedExecutionPlan"
import type { InboxKey } from "./inbox"

// Only grants issued by `issueReplayGrant` are registered here, so a
// structurally identical object (literal, spread, JSON round trip, cast or
// prototype-derived) is never accepted by `assertReplayGrant`.
const issuedReplayGrants = new WeakSet<object>()

/** Opaque proof, issued by core, that replaying one inbox key was authorized by an issued plan. */
export interface ReplayGrant {
  readonly kind: "framework.replay-grant"
  readonly key: Readonly<InboxKey>
  readonly plan: AuthorizedExecutionPlan
}

const sameKey = (a: InboxKey, b: InboxKey): boolean => a.consumerKey === b.consumerKey && a.messageId === b.messageId && a.scopeId === b.scopeId

/**
 * Issues a frozen grant to replay `target`. `plan` must be a mutation plan
 * created by `createAuthorizedExecutionPlan`; the grant is bound to the exact
 * inbox key and cannot be reused for another record.
 */
export function issueReplayGrant(plan: AuthorizedExecutionPlan, target: InboxKey): ReplayGrant {
  if (!isAuthorizedExecutionPlan(plan)) throw new ConfigurationError("Replay grant requires an authorized execution plan")
  if (plan.operationKind !== "mutation") throw new ConfigurationError("Replay grant requires a mutation authorization plan")
  if (!target || typeof target.consumerKey !== "string" || typeof target.messageId !== "string" || typeof target.scopeId !== "string") {
    throw new ConfigurationError("Replay grant requires an inbox key")
  }
  const grant: ReplayGrant = Object.freeze({
    kind: "framework.replay-grant" as const,
    key: Object.freeze({ consumerKey: target.consumerKey, messageId: target.messageId, scopeId: target.scopeId }),
    plan,
  })
  issuedReplayGrants.add(grant)
  return grant
}

/** Adapters call this before replaying `key`: rejects unissued grants and grants bound to another key. */
export function assertReplayGrant(grant: unknown, key: InboxKey): asserts grant is ReplayGrant {
  if (typeof grant !== "object" || grant === null || !issuedReplayGrants.has(grant) || !Object.isFrozen(grant)) {
    throw new ConfigurationError("Replay requires a grant issued by issueReplayGrant")
  }
  if (!sameKey((grant as ReplayGrant).key, key)) throw new ConfigurationError("Replay grant is bound to a different inbox record")
}

/** Shared adapter gate: a verified grant, or the deprecated `authorized: true` boolean; otherwise fails closed. */
export function assertReplayAuthorization(request: { readonly grant?: ReplayGrant; readonly authorized?: true }, key: InboxKey): void {
  if (request.grant !== undefined) return assertReplayGrant(request.grant, key)
  if (request.authorized !== true) throw new ConfigurationError("Replay requires authorization")
}
