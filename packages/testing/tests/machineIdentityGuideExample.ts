// Source of truth for the code blocks in docs/guides/machine-identity.md.
// documentationExamples.test.ts compiles and runs this module and checks that
// every ```ts block in the guide appears here verbatim.
import type { RequestContext } from "@xonava/core/domain"
import { createMachineIdentity, type MachineIdentityStore } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"
import { API_KEY_SECURITY_SCHEME, createApiKeySessionResolver, createMachineIdentityHandlers } from "@xonava/adapters/http"

// --8<-- module
export function machineIdentityFor(store: MachineIdentityStore) {
  return createMachineIdentity({
    store,
    environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() },
    // Your decision for every management action, `scope.grant` included. Only `true` admits.
    authorize: ({ request }) => request.identity.subject.id === "admin",
    // What a key may be scoped to. A scope outside this catalog is refused when the key is issued.
    scopes: { operations: ["reports.export"], entities: { invoices: ["read"] } },
  })
}
// --8<-- end

// --8<-- issue
export async function issueExporterKey(identity: ReturnType<typeof machineIdentityFor>, admin: RequestContext) {
  const account = await identity.createAccount(admin, { name: "nightly-export", owner: "finance" })
  const issued = await identity.createKey(admin, { accountId: account.id, scopes: ["entity:invoices:read"] })
  return { account, keyId: issued.key.keyId, apiKey: issued.secret!.reveal() } // the only time it is readable
}
// --8<-- end

// --8<-- http
export function machineIdentityHttp(
  identity: ReturnType<typeof machineIdentityFor>,
  resolveContext: (request: Request) => Promise<RequestContext>,
  assertValidCsrf: (request: Request) => void,
) {
  return {
    // `normalization.resolveTrustedSession` of your CRUD, write and custom handlers.
    resolveTrustedSession: createApiKeySessionResolver(identity),
    handlers: createMachineIdentityHandlers({ machineIdentity: identity, resolveContext, assertValidCsrf }),
    securitySchemes: { apiKey: API_KEY_SECURITY_SCHEME },
  }
}
// --8<-- end
