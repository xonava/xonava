/**
 * The HTTP routes the request-path benchmarks time: the CRUD handlers an application mounts, over one table, for a trusted tenant session
 * and an ABAC bundle (one bundle masks `secret`). Shared by the release comparison (a real PostgreSQL table) and the CPU-only run (a
 * stubbed store). It uses only the public entry points of a release, so the same code runs against any release; `load(spec)` imports
 * `spec` from the packages of the release under test.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

/** An `import(spec)` that resolves `spec` (and its `exports`) from the packages installed under `root`, wherever this script lives. */
export function loadFrom(root) {
  return async function load(spec) {
    const [name, ...rest] = spec.split("/")
    const packageName = spec.startsWith("@") ? `${name}/${rest.shift()}` : name
    const packageJson = join(root, "node_modules", packageName, "package.json")
    const manifest = JSON.parse(readFileSync(packageJson, "utf8"))
    const subpath = rest.length === 0 ? "." : `./${rest.join("/")}`
    const entry = manifest.exports?.[subpath]
    const pick = (value) => (typeof value === "string" || value === undefined ? value : pick(value.import ?? value.node ?? value.default))
    const target = pick(entry)
    return import(pathToFileURL(join(dirname(packageJson), target ?? manifest.main)).href)
  }
}

export const docDescriptor = {
  name: "benchDoc", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, grp: { type: "string" }, seq: { type: "number" }, name: { type: "string" }, secret: { type: "string" }, body: { type: "string" } },
}
export const DOC_FIELDS = Object.keys(docDescriptor.fields)

/** `load(spec)` imports from the release under test; `provider` is its persistence provider for `benchDoc`; `idempotencyPort` serves the update route. */
export async function createHttpRoutes({ load, provider, idempotencyPort }) {
  const { CRUD } = await load("@xonava/adapters")
  const { InMemoryCacheAdapter } = await load("@xonava/adapters/cache")
  const { defineEntity } = await load("@xonava/core/entity")
  const { bindAbacSecurityDigest, Predicate } = await load("@xonava/core/domain")
  const { z } = await load("zod")
  const { hmacSha256 } = await load("@xonava/core/serialization")
  const principal = Object.freeze({ id: "actor-1", kind: "human", authentication: Object.freeze({ kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" }) })
  const session = Object.freeze({ identity: Object.freeze({ actor: principal, subject: principal }), scope: Object.freeze({ kind: "tenant", tenantId: "t1" }) })
  const routeBinding = (action, prefix) => Object.freeze({
    routeKey: `bench.${action}`, definitionVersion: 1, transport: "http", method: action === "update" ? "PATCH" : "GET", pathTemplate: action === "list" ? "/docs" : "/docs/:id",
    exposure: "authenticated", operationKey: `${prefix}.${action}`, scopeResolution: { kind: "fixed", scope: session.scope }, anonymousPrincipal: { allowed: false },
    inputPolicy: Object.freeze({}), outputPolicy: Object.freeze({}), mutation: action === "update" ? { allowed: true } : { allowed: false }, authorizationPlanKey: "bench",
  })
  const evidence = Object.freeze({ grantId: "bench-grant", purpose: "benchmark", reason: "benchmark", issuedAt: "2026-09-10T00:00:00.000Z", policy: Object.freeze({ policyKey: "bench", policyVersion: 1, policyDigest: "bench-digest", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "continuous" }) })
  const cursorKey = new TextEncoder().encode("benchmark-cursor-key")
  const cursorIntegrity = {
    sign: async (payload) => hmacSha256(cursorKey, payload),
    verify: async (payload, signature) => { const expected = hmacSha256(cursorKey, payload); return expected.length === signature.length && expected.every((byte, index) => byte === signature[index]) },
  }
  const docEntity = (moduleKey, extra) => defineEntity({
    moduleKey, routes: { create: false, delete: false }, cache: false, audit: false, validation: { idParams: z.object({ id: z.string() }), updateBody: z.object({ name: z.string() }) }, entity: docDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    filterableColumns: ["id", "grp", "seq", "name"], sortableColumns: ["id", "seq"], listDefaults: { sortColumn: "id" }, ...extra,
  })
  const abacConditions = { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }
  const abacPolicy = (moduleKey, policyId, priority, payload, when = Predicate.alwaysTrue()) => ({ source: { policyId, scopeType: "tenant_default" }, moduleKey, effect: "allow", priority, payload: { actions: ["read", "update"], capabilities: [], conditions: abacConditions, ...payload }, compiledConditions: when })
  const allowedFields = Object.fromEntries(DOC_FIELDS.map((field) => [field, "allow"]))
  /** Every route runs under a bundle. The masked one hides `secret` the way an application's field policy would. */
  const bundleFor = (moduleKey, masked) => bindAbacSecurityDigest({
    mode: "tenant", moduleKey, context: {}, defaultEffect: "deny", fieldCatalog: {},
    policies: [
      abacPolicy(moduleKey, "rows", 1000, {}, Predicate.neq("grp", "blocked")), abacPolicy(moduleKey, "grants", 5, { fieldAccess: { query: { filter: DOC_FIELDS, search: DOC_FIELDS, sort: DOC_FIELDS } } }),
      ...(masked ? [abacPolicy(moduleKey, "mask-secret", 10, { fieldAccess: { read: { ...allowedFields, secret: "mask" } } })] : []),
    ],
  })
  async function handlersFor(definition, moduleKey, masked) {
    const bundle = await bundleFor(moduleKey, masked)
    return CRUD(definition, {
      adapterDeps: {
        assertValidCsrf: () => undefined,
        resolveModuleAuthorizationFacts: () => Object.freeze({ enabledModuleKeys: [moduleKey], enabledModuleActions: { [moduleKey]: ["manage"] }, enabledModuleCapabilities: { [moduleKey]: ["manage"] } }),
        resolveAbacBundle: async () => bundle,
        createIdempotencyPort: () => idempotencyPort,
      },
      requestNormalization: Object.freeze({
        routeBindings: Object.freeze({ list: routeBinding("list", moduleKey), detail: routeBinding("detail", moduleKey), update: routeBinding("update", moduleKey) }),
        resolverBindings: new Map(), resolveTrustedSession: async () => session, resolveAdmissionEvidence: async () => evidence,
      }),
      scope: { scope: "tenant" }, createPersistence: () => provider, getCacheAdapter: () => Promise.resolve(new InMemoryCacheAdapter()),
      resources: [definition], runtimeCapabilities: { deferredExecution: false, cache: false }, cursorIntegrity,
    })
  }
    const offsetEntity = docEntity("bench.offset", {})
  const cursorEntity = docEntity("bench.cursor", { pagination: { strategy: "cursor", uniqueFields: ["id"] } })
  const abacEntity = docEntity("bench.abac", {})
  const plainRoutes = await handlersFor(offsetEntity, "bench.offset", false)
  const cursorRoutes = await handlersFor(cursorEntity, "bench.cursor", false)
  const abacRoutes = await handlersFor(abacEntity, "bench.abac", true)
    return { plainRoutes, cursorRoutes, abacRoutes }
}
