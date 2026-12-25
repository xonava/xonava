import { ConfigurationError } from "../domain/errors.js"
import { encodeExecutionScopeId, type ExecutionScope } from "../domain/executionScope.js"
import type { ScopeResolver } from "../security/scopeResolver.js"
import { COMPILED_DURABLE_FORMAT_REGISTRY_V1, validateRegistry, type CompiledDurableFormatRegistry } from "../serialization/formatRegistry.js"
import { canonicalSha256Hex } from "../serialization/canonicalJson.js"
import type { GuaranteeId } from "../spec/guarantees.js"
import { CERTIFIED_OPERATIONS_CHECK_KEY, isVerifiedCertificateSet, type VerifiedCertificateSet } from "./certifiedCapabilities.js"
import type { DatasourceDefinition, DelegationRuleDefinition, FrameworkDefinition, FrameworkDefinitionKind, FrameworkReference, OperationRegistration, RouteDefinition, ScopeResolverDefinition } from "./definition.js"
import type { CompiledConsumerPlan, CompiledDatasourceBinding, CompiledDefinitionPlan, CompiledDelegationRule, CompiledEntityPlan, CompiledEventPlan, CompiledFrameworkPlan, CompiledJobPlan, CompiledOperationPlan, CompiledPolicyPlan, CompiledPortBindingRequirement, CompiledReadinessRequirement, CompiledReadModelPlan, CompiledRoutePlan, CompiledSchedulePlan, CompiledScopeResolverBinding, CompiledWorkerBinding, CompiledWorkflowPlan, GuaranteeCertificationV1 } from "./compiledPlan.js"
import { definitionId, resolveDependencyOrder } from "./dependencyGraph.js"
import type { FrameworkDefinitionRegistry } from "./definitionRegistry.js"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity.js"
import { readonlyMap } from "../kernel/readonlyCollections.js"
import { assertUniqueCacheKeyPrefixes } from "../entity/cachePrefixes.js"
import { frameworkIdempotencyScopesCheckKey, frameworkSchemaCheckKey, isFrameworkIdempotencyScopesCheckKey, isFrameworkSchemaCheckKey } from "./readiness.js"

export interface CompileFrameworkOptions {
  readonly frameworkVersion: string; readonly sourceRevision: string; readonly availableCapabilities?: readonly string[]
  readonly scopeResolvers?: readonly ScopeResolver[]; /**
   * Verified certificate sets (`verifyCertificateSet`). They satisfy `definition.requiredGuarantees`: a definition with a
   * datasource needs a proven certification from the set of that datasource's adapter (and build, when the datasource names one);
   * a definition without a datasource is satisfied when any set proves the guarantee. Each set's framework version must equal `frameworkVersion`.
   */
  readonly certificateSets?: readonly VerifiedCertificateSet[]
  readonly durableFormats?: CompiledDurableFormatRegistry
  readonly compiledAt?: string; 
  /** Production plan: adds the reserved readiness requirement `framework-certified-operations`, which only a passed `createCertifiedOperationsStartupCheck` satisfies, so the runtime is not READY before `assertCertifiedOperations` has passed. */
  readonly production?: boolean
}
const SCOPE_KINDS = new Set<ExecutionScope["kind"]>(["application", "tenant", "platform", "system"])
const HEX_256 = /^[a-f0-9]{64}$/
function fail(message: string): never { throw new ConfigurationError(message) }
function nonEmpty(value: unknown, name: string): asserts value is string { if (typeof value !== "string" || value.trim() === "") fail(`${name} must be a non-empty string`) }
function unique(values: readonly string[], name: string): void { if (new Set(values).size !== values.length) fail(`duplicate ${name}, so the plan would hold the same entry twice. Fix: list each ${name} once.`); for (const value of values) nonEmpty(value, name) }
function deepFreeze<T>(value: T): T { return cloneAndFreezeDefinition(value) }
function implicitReferences(definition: FrameworkDefinition): readonly FrameworkReference[] {
  const refs: FrameworkReference[] = [...(definition.references ?? [])]
  const add = (kind: FrameworkReference["kind"], key?: string) => { if (key && !refs.some(r => r.kind === kind && r.key === key)) refs.push({ kind, key }) }
  add("datasource", definition.datasourceKey); add("policy", definition.policyKey)
  for (const key of definition.eventKeys ?? []) add("event", key)
  for (const key of definition.operationKeys ?? []) add("operation", key)
  for (const key of definition.workflowKeys ?? []) add("workflow", key)
  if (definition.kind === "route") add("operation", (definition as RouteDefinition).operationKey)
  if (definition.kind === "route") { const route = definition as RouteDefinition; add("policy", route.authorizationPlanKey); if (route.scopeResolution?.kind === "resolver") add("scopeResolver", route.scopeResolution.resolverKey) }
  return refs
}
function normalize(definition: FrameworkDefinition): FrameworkDefinition {
  const clone = cloneAndFreezeDefinition(definition, true)
  return cloneAndFreezeDefinition({ ...clone, ...(clone.requiredCapabilities ? { requiredCapabilities: [...new Set(clone.requiredCapabilities)].sort() } : {}), references: implicitReferences(clone) }, true)
}
function validateFormats(registry: CompiledDurableFormatRegistry, definitions: readonly FrameworkDefinition[]): void {
  validateRegistry(registry.entries)
  if (registry.byFormatId.size !== registry.entries.length) fail("durable format registry index mismatch: byFormatId does not index every entry once, so formats cannot be looked up reliably. Fix: build the registry with the framework's durable format registry helpers instead of assembling it by hand.")
  for (const entry of registry.entries) {
    const indexed = registry.byFormatId.get(entry.formatId)
    if (!indexed || indexed.formatVersion !== entry.formatVersion || !entry.readableVersions.includes(entry.formatVersion)) fail(`durable format ${entry.formatId} is not current-version readable, so the runtime could not read what it writes. Fix: list the current formatVersion in readableVersions.`)
  }
  // The runtime decodes framework formats against its built-in registry, whatever registry the plan was compiled with.
  // A caller registry may add its own formats, but it cannot claim that a framework format reads or writes a version
  // the runtime does not: the readers-before-writers check below would then certify something the runtime rejects.
  if (registry !== COMPILED_DURABLE_FORMAT_REGISTRY_V1) {
    for (const entry of registry.entries) {
      const runtime = COMPILED_DURABLE_FORMAT_REGISTRY_V1.byFormatId.get(entry.formatId)
      if (!runtime) continue
      if (entry.formatVersion !== runtime.formatVersion || !entry.readableVersions.every(v => runtime.readableVersions.includes(v))) {
        fail(`durable format ${entry.formatId} claims versions the runtime registry does not support, so the plan would certify data the runtime rejects. Fix: declare the framework format with the formatVersion and readableVersions the runtime supports.`)
      }
    }
  }
  for (const definition of definitions) for (const required of definition.requiredFormats ?? []) {
    const actual = registry.byFormatId.get(required.formatId)
    if (!actual) fail(`missing durable format ${required.formatId} required by ${definitionId(definition)}, so its stored data could not be decoded. Fix: register the format in the durable format registry, or remove it from requiredFormats.`)
    if (!required.readableVersions.every(v => actual.readableVersions.includes(v))) fail(`durable format ${required.formatId} reader incompatibility: the registry cannot read every version the definition requires. Fix: add the required versions to the format's readableVersions, or lower the definition's requirement.`)
    if (required.writableVersion !== undefined && actual.formatVersion !== required.writableVersion) fail(`durable format ${required.formatId} writer incompatibility: the registry writes a different version than the definition requires. Fix: align the definition's writableVersion with the registry formatVersion.`)
  }
}
function sealFormats(registry: CompiledDurableFormatRegistry): CompiledDurableFormatRegistry {
  const entries = Object.freeze(registry.entries.map(entry => cloneAndFreezeDefinition(entry, true)))
  return deepFreeze({ entries, byFormatId: readonlyMap(entries.map(entry => [entry.formatId, entry] as const)) })
}

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
const PATH_PARAMETER = /^:[A-Za-z_][A-Za-z0-9_]*$/
const PATH_LITERAL = /^[A-Za-z0-9._~!$&'()*+,;=@%-]+$/

/**
 * Validates an HTTP path template ("/", "/orders/:id") and returns its shape
 * with parameter names erased, so "/orders/:id" and "/orders/:orderId"
 * collide as the ambiguous routes they are.
 */
function routeShape(route: RouteDefinition): string {
  nonEmpty(route.path, `route ${route.key} path`)
  if (route.path === "/") return "/"
  if (!route.path.startsWith("/") || route.path.endsWith("/")) fail(`route ${route.key} path must start with "/" and must not end with "/"`)
  const names = new Set<string>()
  return route.path.split("/").slice(1).map((segment) => {
    if (PATH_PARAMETER.test(segment)) {
      if (names.has(segment)) fail(`route ${route.key} repeats path parameter ${segment}, so the parameter value would be ambiguous. Fix: give each path parameter of the route a distinct name.`)
      names.add(segment)
      return "/:"
    }
    if (segment === "." || segment === ".." || !PATH_LITERAL.test(segment)) fail(`route ${route.key} has an invalid path segment ${JSON.stringify(segment)}, so the path cannot be matched safely. Fix: use literal segments of unreserved path characters, or a :name parameter, and no "." or ".." segments.`)
    return `/${segment}`
  }).join("")
}

/**
 * Route and operation meet here. An `internal` read is callable only from server code, so no route may bind it; a public
 * (unauthenticated) route may bind only a read that declares `exposure: "public"`, never a `protected` read or a mutation;
 * an authenticated route may bind a `protected` or `public` read. A public route that allows mutations is refused too.
 * An operation that does not declare its kind cannot be proven safe, so it is refused (fail closed).
 */
function assertRouteMayBindOperation(route: RouteDefinition, operation: OperationRegistration): void {
  const where = `route ${route.key} bound to operation ${route.operationKey}`
  // 0.6.0: the operation's own `idempotency` policy is the only source of truth; a route no longer restates it.
  if (route.mutation !== undefined && "idempotencyRequirement" in route.mutation) fail(`${where}: route mutation.idempotencyRequirement was removed in 0.6.0, so the route cannot restate the operation's idempotency. Fix: remove it from the route and declare idempotency ({ mode: "required" | "derived" | "forbidden" }) on the bound operation.`)
  if (operation.operationKind !== "read" && operation.operationKind !== "mutation") fail(`${where}: the operation does not declare its operationKind (use operationRegistration), so the route cannot be checked. Fix: register the operation with operationRegistration so it declares a read or mutation kind.`)
  if (route.exposure === "public" && route.mutation?.allowed === true) fail(`public route ${route.key} cannot allow mutations, because a public route has no authenticated caller. Fix: set the route exposure to "authenticated", or remove mutation.allowed from the route.`)
  if (operation.operationKind === "mutation") {
    if (route.exposure === "public") fail(`${where}: a public route cannot bind a mutation operation, because a public route has no authenticated caller. Fix: bind a read with exposure "public", or set the route exposure to "authenticated".`)
    return
  }
  if (operation.readExposure === "internal") fail(`${where}: operation ${route.operationKey} declares exposure "internal" and cannot be bound to a route, because an internal read is callable only from server code. Fix: declare exposure "protected" or "public" on the read operation, or bind a different operation.`)
  if (operation.readExposure === "protected" || operation.readExposure === "public") {
    if (route.exposure === "public" && operation.readExposure !== "public") fail(`${where}: public route ${route.key} may bind only a read with exposure "public", but operation ${route.operationKey} declares "${operation.readExposure}", so an unauthenticated caller could reach it. Fix: declare exposure "public" on the read operation, or set the route exposure to "authenticated".`)
    return
  }
  fail(`${where}: the read operation does not declare a valid readExposure, so the route cannot be checked. Fix: declare exposure as "internal", "protected" or "public" on the read operation.`)
}

export function compileFramework(registry: FrameworkDefinitionRegistry, options: CompileFrameworkOptions): CompiledFrameworkPlan {
  nonEmpty(options.frameworkVersion, "frameworkVersion"); nonEmpty(options.sourceRevision, "sourceRevision")
  registry.transition("OPEN", "NORMALIZING")
  try {
    return compileOpenedRegistry(registry, options)
  } catch (error) {
    // A failed compile must not wedge the process: the registry returns to
    // OPEN so the application can correct its definitions and compile again.
    registry.reopenAfterFailedCompilation()
    throw error
  }
}

function compileOpenedRegistry(registry: FrameworkDefinitionRegistry, options: CompileFrameworkOptions): CompiledFrameworkPlan {
  const definitions = registry.snapshot().map(normalize)
  registry.transition("NORMALIZING", "RESOLVING")
  const startupOrder = resolveDependencyOrder(definitions)
  const byId = new Map(definitions.map(d => [definitionId(d), d]))
  const capabilities = new Set(options.availableCapabilities ?? [])
  unique([...capabilities], "available capability")
  for (const definition of definitions) {
    for (const capability of definition.requiredCapabilities ?? []) if (!capabilities.has(capability)) fail(`missing capability ${capability} required by ${definitionId(definition)}, so the plan cannot run it. Fix: pass the capability in availableCapabilities, or remove it from requiredCapabilities.`)
    if (definition.datasourceKey) {
      const datasource = byId.get(`datasource:${definition.datasourceKey}`) as DatasourceDefinition | undefined
      if (!datasource) fail(`missing datasource ${definition.datasourceKey} required by ${definitionId(definition)}, so its data cannot be reached. Fix: define the datasource, or correct datasourceKey.`)
      for (const capability of definition.requiredCapabilities ?? []) if (!datasource.capabilities.includes(capability)) fail(`datasource ${datasource.key} lacks capability ${capability} required by ${definitionId(definition)}, so the definition would run without it. Fix: declare the capability on the datasource, or use a datasource that has it.`)
    }
  }
  // Entities declare their resolved cache key prefix in config.cache.keyPrefix; an
  // explicit prefix shared by two entities would mix their cached rows.
  assertUniqueCacheKeyPrefixes(definitions.flatMap(d => {
    const keyPrefix = d.kind === "entity" ? (d.config?.cache as { keyPrefix?: unknown } | undefined)?.keyPrefix : undefined
    return typeof keyPrefix === "string" ? [{ owner: definitionId(d), keyPrefix }] : []
  }))
  const formatSource = options.durableFormats ?? COMPILED_DURABLE_FORMAT_REGISTRY_V1
  validateFormats(formatSource, definitions)
  const durableFormats = sealFormats(formatSource)
  registry.transition("RESOLVING", "COMPILING")
  const compiled = definitions.map(definition => deepFreeze({ ...definition, definitionId: definitionId(definition), dependencies: implicitReferences(definition).map(r => `${r.kind}:${r.key}`) }) as CompiledDefinitionPlan)
  const groups = new Map<string, [string, CompiledDefinitionPlan][]>(); for (const plan of compiled) { const list = groups.get(plan.kind) ?? []; list.push([plan.key, plan]); groups.set(plan.kind, list) }
  const group = <K extends FrameworkDefinitionKind>(kind: K): ReadonlyMap<string, CompiledDefinitionPlan<K>> => readonlyMap((groups.get(kind) ?? []).map(([key, plan]) => [key, plan as CompiledDefinitionPlan<K>] as const))
  const resolverPorts = new Map<string, ScopeResolver>(); for (const resolver of options.scopeResolvers ?? []) { nonEmpty(resolver.key, "resolver key"); if (resolverPorts.has(resolver.key)) fail(`duplicate scope resolver ${resolver.key}, so a route could bind either one. Fix: pass one scope resolver runtime per key.`); resolverPorts.set(resolver.key, resolver) }
  const resolverDefinitions = definitions.filter(d => d.kind === "scopeResolver") as ScopeResolverDefinition[]
  const resolverBindings: [string, CompiledScopeResolverBinding][] = []
  for (const definition of resolverDefinitions) { const resolver = resolverPorts.get(definition.key); if (!resolver) fail(`missing scope resolver runtime ${definition.key}, so routes that use it cannot resolve a scope. Fix: pass a scope resolver with that key in scopeResolvers.`); unique(definition.allowedTargetKinds, "resolver target kind"); if (definition.allowedTargetKinds.length === 0) fail(`scope resolver ${definition.key} has no allowed target kinds, so it could resolve no scope. Fix: list at least one of application, tenant, platform or system in allowedTargetKinds.`); if (definition.allowedTargetKinds.some(k => !SCOPE_KINDS.has(k))) fail(`invalid resolver target kind for ${definition.key}: it must be application, tenant, platform or system. Fix: correct allowedTargetKinds.`); resolverBindings.push([definition.key, deepFreeze({ key: definition.key, definitionVersion: definition.definitionVersion, resolver, allowedTargetKinds: [...definition.allowedTargetKinds] })]) }
  for (const key of resolverPorts.keys()) if (!resolverDefinitions.some(d => d.key === key)) fail(`scope resolver runtime ${key} has no definition, so the plan would carry an undeclared resolver. Fix: define a scopeResolver with that key, or remove the runtime.`)
  const resolverMap = readonlyMap(resolverBindings)
  const routeEntries: [string, CompiledRoutePlan][] = []
  const routeShapes = new Map<string, string>()
  for (const raw of definitions.filter(d => d.kind === "route") as RouteDefinition[]) {
    nonEmpty(raw.method, `route ${raw.key} method`)
    const method = raw.method.toUpperCase()
    if (!HTTP_METHODS.has(method)) fail(`route ${raw.key} has unsupported HTTP method ${raw.method}, so it could never be matched. Fix: use GET, POST, PUT, PATCH, DELETE, HEAD or OPTIONS.`)
    const shape = `${method} ${routeShape(raw)}`
    const clash = routeShapes.get(shape)
    if (clash !== undefined) fail(`routes ${clash} and ${raw.key} both handle ${method} ${raw.path}, so a request would match either. Fix: give one route a different method or path.`)
    routeShapes.set(shape, raw.key)
    const operation = byId.get(`operation:${raw.operationKey}`); if (!operation) fail(`route ${raw.key} references missing operation ${raw.operationKey}, so it would serve nothing. Fix: define the operation, or correct operationKey.`)
    const policyKey = raw.authorizationPlanKey ?? raw.policyKey ?? operation.policyKey; if (!policyKey || !byId.has(`policy:${policyKey}`)) fail(`route ${raw.key} references missing authorization policy, so its requests could not be authorized. Fix: define the policy, and set policyKey or authorizationPlanKey on the route or its operation.`)
    const scopeResolution = raw.scopeResolution
    if (!scopeResolution) fail(`route ${raw.key} has no scope resolution plan, so its execution scope is unknown. Fix: declare scopeResolution on the route.`)
    if (scopeResolution.kind === "resolver") { const binding = resolverMap.get(scopeResolution.resolverKey); if (!binding) fail(`route ${raw.key} references missing scope resolver ${scopeResolution.resolverKey}, so its scope cannot be resolved. Fix: define the scope resolver, or correct resolverKey.`); unique(scopeResolution.allowedTargetKinds, "route target kind"); if (scopeResolution.allowedTargetKinds.length === 0) fail(`route ${raw.key} has no allowed target kinds, so it could resolve no scope. Fix: list the target kinds the route may resolve in scopeResolution.allowedTargetKinds.`); if (scopeResolution.allowedTargetKinds.some(k => !binding.allowedTargetKinds.includes(k))) fail(`route ${raw.key} widens resolver target kinds, because it allows a kind its scope resolver does not. Fix: allow only target kinds that the scope resolver also lists.`) }
    else { encodeExecutionScopeId(scopeResolution.scope); if (raw.exposure === "public") fail(`public route ${raw.key} must use resolver scope resolution`) }
    assertRouteMayBindOperation(raw, operation as OperationRegistration)
    const isPublic = raw.exposure === "public"
    routeEntries.push([raw.key, deepFreeze({ key: raw.key, routeKey: raw.key, definitionVersion: raw.definitionVersion, transport: "http", method, pathTemplate: raw.path, exposure: raw.exposure, operationKey: raw.operationKey, scopeResolution, anonymousPrincipal: isPublic ? { allowed: true, principal: { kind: "anonymous", id: "anonymous", authentication: { kind: "anonymous" } } } : { allowed: false }, inputPolicy: raw.inputPolicy ?? {}, outputPolicy: raw.outputPolicy ?? {}, mutation: raw.mutation?.allowed === true ? { allowed: true } : { allowed: false }, authorizationPlanKey: policyKey })])
  }
  for (const raw of definitions.filter(d => d.kind === "delegationRule") as DelegationRuleDefinition[]) { unique(raw.fromKinds, "delegation source kind"); unique(raw.toKinds, "delegation target kind"); unique(raw.capabilities, "delegation capability"); if ((raw.maximumDepth ?? 1) !== 1) fail(`delegation rule ${raw.key} must use maximum depth 1`); if (raw.allowImpersonation) fail(`delegation rule ${raw.key} cannot enable nested impersonation, because delegation grants no further impersonation. Fix: remove allowImpersonation from the rule.`) }
  const certificationEntries: [string, GuaranteeCertificationV1][] = []
  for (const set of options.certificateSets ?? []) {
    if (!isVerifiedCertificateSet(set)) fail("certificate set is not verified, so its certifications cannot be trusted. Fix: pass the result of verifyCertificateSet.")
    if (set.frameworkVersion !== options.frameworkVersion) fail(`certificate set for ${set.adapter.packageName}: framework version mismatch, so its evidence was produced for another framework version. Fix: pass certificate sets that match options.frameworkVersion, or regenerate them.`)
    for (const cert of set.certifications) {
      const key = `${cert.adapter.packageName}:${cert.adapter.adapterBuildId}:${cert.guarantee}`
      if (certificationEntries.some(([k]) => k === key)) fail(`duplicate guarantee certification ${key}, so the plan could not tell which applies. Fix: pass each certificate set once.`)
      certificationEntries.push([key, cert])
    }
  }
  const certifications = readonlyMap(certificationEntries)
  const requirements: [string, readonly GuaranteeId[]][] = []
  for (const definition of definitions) if (definition.requiredGuarantees?.length) { const planKey = definitionId(definition); const required = Object.freeze([...new Set(definition.requiredGuarantees)]); requirements.push([planKey, required]); const datasource = definition.datasourceKey ? byId.get(`datasource:${definition.datasourceKey}`) as DatasourceDefinition | undefined : undefined; for (const guarantee of required) { const matches = [...certifications.values()].filter(c => c.guarantee === guarantee && c.status === "proven" && (!datasource || (c.adapter.packageName === datasource.adapter && (!datasource.adapterBuildId || c.adapter.adapterBuildId === datasource.adapterBuildId)))); if (!matches.length) fail(`missing proven certification ${guarantee} required by ${planKey}, so the guarantee is unproven for its adapter. Fix: pass a verified certificate set that proves it for the datasource adapter, or remove it from requiredGuarantees.`) } }
  const policyEntries = groups.get("policy") ?? []; const policyDigests = readonlyMap(policyEntries.map(([key, plan]) => [key, canonicalSha256Hex(plan)] as const))
  const datasources = readonlyMap((groups.get("datasource") ?? []).map(([key, plan]) => { const d = plan as CompiledDefinitionPlan & DatasourceDefinition; unique(d.capabilities, "datasource capability"); return [key, d] as const }))
  const readinessByKey = new Map<string, CompiledReadinessRequirement>(); const portsByKey = new Map<string, CompiledPortBindingRequirement>(); const workers: CompiledWorkerBinding[] = []
  for (const definition of definitions) { for (const req of definition.readiness ?? []) { if (req.key === CERTIFIED_OPERATIONS_CHECK_KEY) fail(`readiness requirement ${req.key} in ${definitionId(definition)} is reserved: the compiler adds it to production plans. Fix: remove the requirement from the definition.`); if (isFrameworkSchemaCheckKey(req.key) || isFrameworkIdempotencyScopesCheckKey(req.key)) fail(`readiness requirement ${req.key} in ${definitionId(definition)} is reserved: the compiler adds it to every plan that declares a datasource. Fix: remove the requirement from the definition.`); const prior = readinessByKey.get(req.key); if (prior && prior.description !== req.description) fail(`conflicting readiness requirement ${req.key}: two definitions declare it with different descriptions, so the plan cannot hold both. Fix: give both the same description, or use different keys.`); readinessByKey.set(req.key, deepFreeze({ ...req })) }; for (const req of definition.requiredPorts ?? []) { const next = deepFreeze({ key: req.key, capability: req.capability, optional: req.optional === true }); const prior = portsByKey.get(req.key); if (prior && (prior.capability !== next.capability || prior.optional !== next.optional)) fail(`conflicting runtime port ${req.key}: two definitions declare it with a different capability or optionality, so one binding cannot satisfy both. Fix: declare the same capability and optional flag, or use different keys.`); portsByKey.set(req.key, next) }; if (["consumer", "job", "schedule", "workflow"].includes(definition.kind)) workers.push(deepFreeze({ key: definition.key, definitionKey: definitionId(definition), kind: definition.kind as CompiledWorkerBinding["kind"] })) }
  // A datasource is the plan's record of a bound database, and the framework's stores keep their tables in it: such a plan
  // becomes READY only after the framework schema version check passes.
  if (options.production === true) readinessByKey.set(CERTIFIED_OPERATIONS_CHECK_KEY, { key: CERTIFIED_OPERATIONS_CHECK_KEY, description: "certified operations check passed (run by readyAfterStartupChecks)" })
  for (const datasourceKey of datasources.keys()) { const key = frameworkSchemaCheckKey(datasourceKey); readinessByKey.set(key, { key, description: `framework schema version check passed for datasource ${datasourceKey} (run by readyAfterStartupChecks)` }); const scopesKey = frameworkIdempotencyScopesCheckKey(datasourceKey); readinessByKey.set(scopesKey, { key: scopesKey, description: `no legacy tenant: idempotency scope rows remain for datasource ${datasourceKey} (run by readyAfterStartupChecks)` }) }
  registry.transition("COMPILING", "SEALED")
  return deepFreeze({ framework: { frameworkVersion: options.frameworkVersion, sourceRevision: options.sourceRevision, compiledAt: options.compiledAt ?? new Date().toISOString() }, definitions: {
    entities: group("entity"),
    operations: group("operation"),
    readModels: group("readModel"),
    events: group("event"),
    consumers: group("consumer"),
    jobs: group("job"),
    schedules: group("schedule"),
    workflows: group("workflow"),
  }, routes: readonlyMap(routeEntries), datasources, authority: {
    delegationRules: group("delegationRule"), scopeResolvers: resolverMap,
  }, authorization: { policies: group("policy"), digests: policyDigests }, guarantees: { certifications, requirementsByPlan: readonlyMap(requirements) }, durableFormats, readiness: { requirements: Object.freeze([...readinessByKey.values()]) }, runtimeBindings: { requiredPorts: Object.freeze([...portsByKey.values()]), workerBindings: Object.freeze(workers), startupOrder } })
}
