import { beforeEach, describe, expect, it } from "vitest"
import { createJobRegistry, dispatchDueJobs } from "@xonava/core/execution"
import { createMachineIdentity } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"
import { bulkApp } from "../../../../testing/integration/shared/bulk.js"
import { memoryStore } from "../../../../core/src/machine-identity/__tests__/harness"
import { canonicalRequestNormalization, trustedSession } from "../../http/__tests__/canonicalRequest"
import { createApiKeySessionResolver, createMachineIdentityHandlers } from "../../http/machineIdentity"
import { resolveEndpointRequestContext } from "../../http/customEndpoint"
import { sqliteDriver } from "./sqliteDriver"

beforeEach(async () => { await sqliteDriver.reset() })

const MODULE = "bulk.items"
const csv = "sku,name,qty,owner\na,one,1,amy\nb,two,2,amy\n"
const scopesOf = (...actions: string[]) => actions.map((action) => `entity:${MODULE}:${action}`)

async function setup(scopes: string[], uploadLifetimeMs?: number) {
  const human = trustedSession({ kind: "tenant", tenantId: "tenant-1" })
  const machineIdentity = createMachineIdentity({
    store: memoryStore().store,
    environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() },
    authorize: () => true,
    scopes: { operations: [], entities: { [MODULE]: ["read", "create", "update", "delete", "import", "export"] } },
  })
  const base = canonicalRequestNormalization(human, MODULE)
  const management = createMachineIdentityHandlers({ machineIdentity, resolveContext: (request) => resolveEndpointRequestContext({ request, routeKey: "create", normalization: base }), assertValidCsrf: () => undefined })
  const call = (body: unknown, headers: Record<string, string> = {}) => new Request("https://bulk.test/x", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const account = await (await management.createAccount(call({ name: "svc", owner: "o" }))).json() as { id: string }
  const issued = await (await management.createKey(call({ scopes }, { "idempotency-key": "k-1" }), { accountId: account.id })).json() as { secret: string; key: { keyId: string } }
  const resolver = createApiKeySessionResolver(machineIdentity)
  let asRequester: "stored" | "unrestricted" | "copy" = "stored"
  const app = bulkApp(sqliteDriver, {
    ...(uploadLifetimeMs === undefined ? {} : { imports: { uploadLifetimeMs } }),
    runtime: { requestNormalization: { ...base, resolveTrustedSession: resolver } },
    stores: {
      // What a host does for a key's job: the identity of the stored authority, unchanged.
      resolveSession: async (authority: import("@xonava/core/security").DurableExecutionAuthorityV1) => asRequester === "unrestricted"
        ? trustedSession(authority.scope, authority.provenance.actor.id)
        : asRequester === "copy"
          ? { identity: { actor: { ...authority.provenance.actor }, subject: { ...authority.provenance.subject } }, scope: authority.scope }
          : { identity: { actor: authority.provenance.actor, subject: authority.provenance.subject }, scope: authority.scope },
    },
  })
  const auth = { authorization: `Bearer ${issued.secret}` }
  const upload = () => app.handlers.upload(new Request("https://bulk.test/uploads?format=csv", { method: "POST", headers: { ...auth, "content-length": String(csv.length) }, body: csv }))
  const startImport = async () => {
    const uploaded = await (await upload()).json() as { uploadId: string }
    return app.handlers.start(app.post("/imports", { uploadId: uploaded.uploadId }, { ...auth, "idempotency-key": "i-1" }))
  }
  const startExport = () => app.handlers.exportStart(app.post("/exports", { format: "csv" }, { ...auth, "idempotency-key": "e-1" }))
  const dispatch = async () => {
    const registry = createJobRegistry()
    for (const definition of app.bulk.jobs) registry.register(definition)
    return dispatchDueJobs({ store: sqliteDriver.jobs(), registry, workerId: "w", leaseDurationMs: 30_000, claimLimit: 10, authorityRevalidator: machineIdentity.authorityRevalidator(), requester: { scope: "tenant", tenantId: "tenant-1", actorId: "worker" } } as never)
  }
  const job = (id: string) => sqliteDriver.jobs().getById({ id, requester: { scope: "tenant", tenantId: "tenant-1", actorId: "a" } })
  const revoke = () => management.revokeKey(call({}, { "idempotency-key": "r" }), { keyId: issued.key.keyId })
  return { app, auth, account, issued, upload, startImport, startExport, dispatch, job, revoke, answerAs: (as: "unrestricted" | "copy") => { asRequester = as } }
}

describe("bulk started with an API key", () => {
  it("imports and exports in the job under the key's scopes", async () => {
    const t = await setup(scopesOf("import", "create", "export", "read"))
    const started = await t.startImport()
    expect(started.status).toBe(202)
    const { jobId } = await started.json() as { jobId: string }
    await t.dispatch()
    expect((await t.job(jobId))?.lastError ?? null).toBeNull()
    expect((await t.app.items()).map((item) => item.sku)).toEqual(["a", "b"])
    const exporting = await t.startExport()
    expect(exporting.status).toBe(202)
    const out = await exporting.json() as { jobId: string }
    await t.dispatch()
    expect((await t.job(out.jobId))?.lastError ?? null).toBeNull()
    expect((await t.job(out.jobId))?.status).toBe("succeeded")
  })

  it("refuses a key without the action of the route", async () => {
    const none = await setup(scopesOf("create", "read"))
    expect((await none.upload()).status).toBe(403)
    expect((await none.startExport()).status).toBe(403)
  })

  it("refuses every row of a key that may import but not create", async () => {
    const t = await setup(scopesOf("import"))
    const started = await t.startImport()
    expect(started.status).toBe(202)
    const { jobId } = await started.json() as { jobId: string }
    await t.dispatch()
    expect(await t.app.json(t.app.handlers.status(new Request(`https://bulk.test/imports?jobId=${jobId}`, { headers: t.auth })))).toMatchObject({ created: 0, failed: 2 })
    expect(await t.app.items()).toEqual([])
  })

  it.each(["unrestricted", "copy"] as const)("refuses a session that answers with an %s principal", async (as) => {
    const t = await setup(scopesOf("import", "create"))
    const { jobId } = await (await t.startImport()).json() as { jobId: string }
    t.answerAs(as)
    await t.dispatch()
    expect(JSON.stringify((await t.job(jobId))?.lastError)).toMatch(/BULK_AUTHORITY_DENIED/)
    expect(await t.app.items()).toEqual([])
  })

  it("never runs the job of a revoked key, and still removes its files", async () => {
    const t = await setup(scopesOf("import", "create"), 1_000)
    const { jobId } = await (await t.startImport()).json() as { jobId: string }
    expect((await t.revoke()).status).toBe(200)
    await t.dispatch()
    expect((await t.job(jobId))?.status).not.toBe("succeeded")
    expect(await t.app.items()).toEqual([])
    const uploaded = t.app.stored.filter((key) => key.includes("/uploads/"))
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await t.dispatch()
    for (const key of uploaded) expect(await t.app.objects.head({ key }), key).toBeNull()
  })
})
