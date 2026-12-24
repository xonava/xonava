import { ForbiddenError } from "./errors.js"
import { principalRestriction } from "./principalRestriction.js"
import type { ExecutionIdentity, Principal } from "./principal.js"

// Which key principals authentication really issued. A spread copy, a JSON round trip or a cast is not in the set. Marking is
// deliberately not exported from the package: only the machine-identity module issues.
const issued = new WeakSet<object>()

export function markIssuedApiKeyPrincipal(principal: Principal): void { issued.add(principal) }

/**
 * For a live request: an API-key principal is accepted only as the object `authenticate()` issued, so nothing can copy one and
 * widen its restriction on the way to the request context. No effect on other principals.
 */
export function assertIssuedApiKeyIdentity(identity: ExecutionIdentity): void {
  for (const principal of [identity.actor, identity.subject]) {
    if (principalRestriction(principal) !== undefined && !(issued.has(principal) && Object.isFrozen(principal))) {
      throw new ForbiddenError("The API-key principal was not issued by authenticate(), so it is refused. Fix: return the identity that authenticate() gave you, unchanged.")
    }
  }
}
