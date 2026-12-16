// --8<-- session
import type { FrameworkRequestNormalization } from "@xonava/adapters/server"
import type { CompiledRouteBinding, CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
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

const ROUTES = {
  list: { method: "GET", path: "/tasks", mutation: false },
  detail: { method: "GET", path: "/tasks/:id", mutation: false },
  create: { method: "POST", path: "/tasks", mutation: true },
  update: { method: "PATCH", path: "/tasks/:id", mutation: true },
  delete: { method: "DELETE", path: "/tasks/:id", mutation: true },
  complete: { method: "POST", path: "/tasks/:id/complete", mutation: true },
} as const

function routeBinding(action: keyof typeof ROUTES): CompiledRouteBinding {
  const route = ROUTES[action]
  return {
    routeKey: `tasks.${action}`,
    definitionVersion: 1,
    transport: "http",
    method: route.method,
    pathTemplate: route.path,
    exposure: "authenticated",
    operationKey: `${MODULE_KEY}.${action}`,
    scopeResolution: { kind: "resolver", resolverKey: "session-tenant", allowedTargetKinds: ["tenant"] },
    anonymousPrincipal: { allowed: false },
    inputPolicy: {},
    outputPolicy: {},
    mutation: { allowed: route.mutation },
    authorizationPlanKey: MODULE_KEY,
  }
}

export function createRequestNormalization(
  verifyLogin: (request: Request) => Promise<VerifiedLogin | undefined>,
): FrameworkRequestNormalization {
  return {
    routeBindings: {
      list: routeBinding("list"),
      detail: routeBinding("detail"),
      create: routeBinding("create"),
      update: routeBinding("update"),
      delete: routeBinding("delete"),
      complete: routeBinding("complete"),
    },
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
