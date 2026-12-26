// --8<-- session
import type { ApplicationRuntime } from "@xonava/adapters/http"
import type { CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
import { ForbiddenError, type Principal } from "@xonava/core/domain"
import { createVerifiedScopeResolution, type ScopeResolver } from "@xonava/core/security"
import { MODULE_KEY } from "./task.js"

/** What your authentication layer proves about a request: who, in which tenant. */
export interface VerifiedLogin {
  userId: string
  tenantId: string
  sessionId: string
}

// The tenant comes from the verified session, never from the request.
const tenantFromSession: ScopeResolver = {
  key: "session-tenant",
  async resolve(input) {
    const tenantId = input.sessionFacts?.tenantId
    if (typeof tenantId !== "string" || tenantId === "") throw new ForbiddenError("No tenant in the verified session")
    return createVerifiedScopeResolution("session-tenant", { kind: "tenant", tenantId })
  },
}

const resolverBinding: CompiledScopeResolverBinding = {
  key: "session-tenant",
  definitionVersion: 1,
  resolver: tenantFromSession,
  allowedTargetKinds: ["tenant"],
}

export function createRequestNormalization(
  verifyLogin: (request: Request) => Promise<VerifiedLogin | undefined>,
): ApplicationRuntime["requestNormalization"] {
  return {
    resolverBindings: new Map([[resolverBinding.key, resolverBinding]]),
    // The only place that decides who the caller is. Return undefined and the route answers 401.
    async resolveTrustedSession({ request }) {
      const login = await verifyLogin(request)
      if (!login) return undefined
      const member: Principal = {
        id: login.userId,
        kind: "human",
        authentication: {
          kind: "authenticated",
          method: "password",
          authenticatedAt: new Date().toISOString(),
          sessionId: login.sessionId,
        },
      }
      return {
        identity: { actor: member, subject: member },
        scope: { kind: "tenant", tenantId: login.tenantId },
        resolverFacts: { tenantId: login.tenantId },
      }
    },
    async resolveAdmissionEvidence() {
      const now = new Date().toISOString()
      return {
        grantId: "member-session",
        purpose: "task-management",
        reason: "authenticated member",
        issuedAt: now,
        policy: {
          policyKey: MODULE_KEY,
          policyVersion: 1,
          policyDigest: "task-management",
          evaluatedAt: now,
          authorizationModel: "continuous",
        },
      }
    },
  }
}
// --8<-- end
