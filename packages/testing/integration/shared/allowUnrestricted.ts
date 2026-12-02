import type { AuthorizationOperationContext } from "@xonava/core/operation"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"

/**
 * Integration-test authorizer for operations that are about something other than authorization: it allows the
 * mutation with an explicit unrestricted plan limited to `writableFields`. Strict mutation authority is the
 * default since 0.5.0, so a bare `{ allowed: true }` no longer runs a mutation.
 */
export function allowUnrestricted(...writableFields: string[]) {
  return {
    authorize: async ({ operation }: { operation: AuthorizationOperationContext }) => {
      const request = operation.request
      if (!request) return { allowed: true as const }
      return { allowed: true as const, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(writableFields) }) }
    },
  }
}
