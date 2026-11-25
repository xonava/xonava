import type { AuthorizationOperationContext } from "@xonava/core/operation"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"

/**
 * Test authorizer for write-handler tests that are about something other than authorization: it allows the
 * mutation with an explicit unrestricted plan (strict mutation authority is the default since 0.5.0), so the
 * run exercises the real strict path instead of opting out of it.
 */
export const allowUnrestricted = {
  authorize: async ({ operation }: { operation: AuthorizationOperationContext }) => {
    const request = operation.request
    if (!request) return { allowed: true as const }
    return {
      allowed: true as const,
      plan: createUnrestrictedMutationPlan({
        identity: request.identity,
        scope: request.scope,
        writableFields: new Set(["id", "name", "status", "title", "tenantId", "version", "createdAt", "updatedAt", "deletedAt", "email", "value", "amount"]),
      }),
    }
  },
}
