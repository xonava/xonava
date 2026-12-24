import type { CompiledFrameworkPlan, CompiledOperationPlan, CompiledRoutePlan } from "../bootstrap/compiledPlan"
import { ConfigurationError } from "../domain/errors"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { canonicalJsonString } from "../serialization/canonicalJson"
import type { OperationRunner } from "./createOperation"
import type { OperationDefinition } from "./operationDefinition"

/**
 * Inspection view of the guarantees each operation entry point relies on.
 *
 * The manifest is not a second source of truth. It reads two artifacts that already exist and are frozen:
 * the validated `OperationDefinition` (`OperationRunner.definition`, normalized by `createOperation`) for the
 * operation's transaction, audit, outbox, hooks, authorization port, capabilities and data access, and the
 * `CompiledFrameworkPlan` for the route's authorization policy key, idempotency requirement and scope resolution
 * and for the operation plan's declared capabilities and guarantees. Enforcement reads the same artifacts, so the
 * manifest cannot describe a guarantee that enforcement does not see.
 *
 * Out of scope: effects produced imperatively inside `execute()` (durable effects, outbox records, jobs and events
 * staged at run time) and hooks other than `afterCommit`. Optimistic concurrency is enforced per write call, not
 * declared per operation, so the manifest records that explicitly rather than inferring it.
 */
export const INVARIANT_MANIFEST_VERSION = 1 as const

export type InvariantAtomicityMode = "none" | "preferred" | "required" | "atomic-batch"

export interface OperationInvariantSection {
  readonly kind: "read" | "mutation"
  readonly securitySensitive: boolean
  readonly policyKey: string | null
  readonly authorization: { readonly kind: "port" | "none" }
  readonly transaction: {
    readonly atomicity: InvariantAtomicityMode
    readonly transactionOptions: { readonly isolationLevel: string | null; readonly accessMode: string | null; readonly timeoutMs: number | null } | null
    readonly retry: {
      readonly maxAttempts: number
      readonly on: readonly string[]
      readonly backoff: { readonly initialMs: number | null; readonly maxMs: number | null; readonly multiplier: number | null; readonly jitter: string | null } | null
    } | null
    readonly execution: "none" | "transaction"
    readonly atomicBatchFallback: boolean
    /** The operation declared `atomicity.savepoints`: it may run steps in savepoints and needs a provider that proves them. */
    readonly savepoints: boolean
  }
  readonly occ: { readonly declaredAtOperation: false; readonly enforcedBy: "per-write-call" }
  /** Present only on an operation that declares `approval`. `"computed"`: the number is derived from each input. */
  readonly approval?: { readonly definitionVersion: number; readonly expiresInMs: number; readonly requiredApprovals: number | "computed" }
  readonly audit: {
    readonly enabled: boolean
    readonly action: string | null
    readonly resourceType: string | null
    readonly required: boolean
    readonly auditGuarantee: string | null
    readonly fallbackAuditGuarantee: string | null
  }
  readonly effects: {
    readonly outboxRequired: boolean
    readonly afterCommitHooks: number
    readonly declaredRequiredGuarantees: readonly string[]
  }
  readonly capabilities: { readonly runtime: readonly string[]; readonly framework: readonly string[] }
  readonly dataAccess: {
    readonly datasourceKey: string
    readonly resources: readonly { readonly kind: string; readonly key: string; readonly access: string; readonly source: string | null }[]
  } | null
}

export type InvariantEntryPoint =
  | {
      readonly boundByRoute: true
      readonly routeKey: string
      readonly method: string
      readonly pathTemplate: string
      readonly exposure: string
      readonly authorizationPolicyKey: string
      readonly scope: { readonly kind: "fixed"; readonly scopeKind: string } | { readonly kind: "resolver"; readonly resolverKey: string; readonly allowedTargetKinds: readonly string[] }
      readonly idempotency: { readonly applicable: false } | { readonly applicable: true; readonly requirement: string }
    }
  | { readonly boundByRoute: false }

export interface InvariantManifestEntry {
  /** `route:<routeKey>` for a bound entry point, `operation:<key>` for an operation no route binds. */
  readonly id: string
  readonly operationKey: string
  readonly entryPoint: InvariantEntryPoint
  readonly operation: OperationInvariantSection
}

export interface OperationInvariantManifest {
  readonly manifestVersion: typeof INVARIANT_MANIFEST_VERSION
  /** The framework release only. The source revision is deliberately absent: it changes on every commit, so a stored expected manifest would drift each time. */
  readonly framework: { readonly frameworkVersion: string }
  readonly entries: readonly InvariantManifestEntry[]
}

/**
 * A runner of any input and result type. Its `definition` mixes input and result types in parameter positions
 * (`execute`, hooks), so no single concrete `OperationRunner<I, R>` is assignable to a narrower alias.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyOperationRunner = OperationRunner<any, any>

export interface CompileInvariantManifestInput {
  readonly plan: CompiledFrameworkPlan
  readonly operations: readonly AnyOperationRunner[]
}

function fail(message: string): never {
  throw new ConfigurationError(message)
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortedCopy(values: readonly string[] | undefined): readonly string[] {
  return [...(values ?? [])].sort(byText)
}

/**
 * Compiles the manifest for every route entry point of `plan` and for every operation no route binds.
 * Fails closed: each route needs exactly one operation runner, each runner needs an operation in the plan, and each
 * plan operation needs a runner, so no guarantee is left undescribed or defaulted.
 */
export function compileInvariantManifest(input: CompileInvariantManifestInput): OperationInvariantManifest {
  const runners = new Map<string, AnyOperationRunner>()
  for (const runner of input.operations) {
    if (runners.has(runner.key)) fail(`duplicate operation runner for ${runner.key}, so the manifest would describe the operation twice. Fix: pass one runner per operation key.`)
    runners.set(runner.key, runner)
  }
  const planOperations = input.plan.definitions.operations
  for (const key of runners.keys()) if (!planOperations.has(key)) fail(`operation runner ${key} is not in the compiled plan, so its guarantees would go undescribed. Fix: define the operation in the plan, or remove the runner.`)
  for (const key of planOperations.keys()) if (!runners.has(key)) fail(`no operation runner for compiled operation ${key}, so its guarantees would be undescribed or defaulted. Fix: pass a runner for the operation.`)

  const entries: InvariantManifestEntry[] = []
  const bound = new Set<string>()
  for (const route of input.plan.routes.values()) {
    const runner = runners.get(route.operationKey)
    if (!runner) fail(`no operation runner for route ${route.routeKey}, so the route's guarantees would be undescribed or defaulted. Fix: pass a runner for the operation the route binds.`)
    bound.add(route.operationKey)
    entries.push({
      id: `route:${route.routeKey}`,
      operationKey: route.operationKey,
      entryPoint: routeEntryPoint(route, runner),
      operation: operationSection(runner, planOperations.get(route.operationKey)!),
    })
  }
  for (const [key, runner] of runners) {
    if (bound.has(key)) continue
    entries.push({
      id: `operation:${key}`,
      operationKey: key,
      entryPoint: { boundByRoute: false },
      operation: operationSection(runner, planOperations.get(key)!),
    })
  }
  entries.sort((a, b) => byText(a.id, b.id))

  return cloneAndFreezeDefinition({
    manifestVersion: INVARIANT_MANIFEST_VERSION,
    framework: { frameworkVersion: input.plan.framework.frameworkVersion },
    entries,
  }, true)
}

function routeEntryPoint(route: CompiledRoutePlan, runner: AnyOperationRunner): InvariantEntryPoint {
  const scope = route.scopeResolution
  return {
    boundByRoute: true,
    routeKey: route.routeKey,
    method: route.method,
    pathTemplate: route.pathTemplate,
    exposure: route.exposure,
    authorizationPolicyKey: route.authorizationPlanKey,
    scope: scope.kind === "fixed"
      ? { kind: "fixed", scopeKind: scope.scope.kind }
      : { kind: "resolver", resolverKey: scope.resolverKey, allowedTargetKinds: sortedCopy(scope.allowedTargetKinds) },
    // The requirement is the bound operation's own idempotency policy mode, never a restatement on the route.
    idempotency: route.mutation.allowed && runner.definition.kind === "mutation"
      ? { applicable: true, requirement: runner.definition.idempotency.mode }
      : { applicable: false },
  }
}

function operationSection(runner: AnyOperationRunner, plan: CompiledOperationPlan): OperationInvariantSection {
  const definition = runner.definition as OperationDefinition<unknown, unknown>
  const atomicity = definition.atomicity
  const standard = atomicity?.kind === "standard" ? atomicity : undefined
  const retry = standard?.retry
  const options = standard?.transactionOptions
  const audit = definition.audit
  const afterCommit = definition.afterCommit
  const dataAccess = definition.dataAccess
  const batchFallback = (definition as { readonly atomicBatch?: unknown }).atomicBatch
  const approval = definition.approval
  return {
    ...(approval === undefined ? {} : { approval: { definitionVersion: approval.definitionVersion, expiresInMs: approval.expiresInMs, requiredApprovals: typeof approval.requiredApprovals === "function" ? "computed" as const : approval.requiredApprovals } }),
    kind: definition.kind,
    securitySensitive: definition.securitySensitive === true,
    policyKey: plan.policyKey ?? null,
    authorization: { kind: definition.authorization === undefined ? "none" : "port" },
    transaction: {
      atomicity: atomicity === undefined ? "none" : atomicity.kind === "atomic-batch" ? "atomic-batch" : standard!.mode,
      transactionOptions: options === undefined
        ? null
        : { isolationLevel: options.isolationLevel ?? null, accessMode: options.accessMode ?? null, timeoutMs: options.timeoutMs ?? null },
      retry: retry === undefined
        ? null
        : {
            maxAttempts: retry.maxAttempts,
            on: sortedCopy(retry.on),
            backoff: retry.backoff === undefined
              ? null
              : { initialMs: retry.backoff.initialMs ?? null, maxMs: retry.backoff.maxMs ?? null, multiplier: retry.backoff.multiplier ?? null, jitter: retry.backoff.jitter ?? null },
          },
      execution: definition.execution === undefined ? "none" : definition.execution.kind,
      atomicBatchFallback: batchFallback !== undefined,
      savepoints: standard?.savepoints === true,
    },
    occ: { declaredAtOperation: false, enforcedBy: "per-write-call" },
    audit: {
      enabled: audit !== undefined,
      action: audit?.action ?? null,
      resourceType: audit?.resourceType ?? null,
      required: audit?.required === true,
      auditGuarantee: audit?.auditGuarantee ?? null,
      fallbackAuditGuarantee: audit?.fallbackAuditGuarantee ?? null,
    },
    effects: {
      outboxRequired: definition.outbox?.required === true,
      afterCommitHooks: afterCommit === undefined ? 0 : Array.isArray(afterCommit) ? afterCommit.length : 1,
      declaredRequiredGuarantees: sortedCopy(plan.requiredGuarantees),
    },
    capabilities: {
      runtime: sortedCopy(definition.requiredRuntimeCapabilities),
      framework: sortedCopy(plan.requiredCapabilities),
    },
    dataAccess: dataAccess === undefined
      ? null
      : {
          datasourceKey: dataAccess.datasourceKey,
          resources: [...dataAccess.resources]
            .map(resource => ({ kind: resource.kind, key: resource.key, access: resource.access, source: resource.source ?? null }))
            .sort((a, b) => byText(`${a.kind}:${a.key}`, `${b.kind}:${b.key}`)),
        },
  }
}

/** The stable JSON text of a manifest (RFC 8785 key order), suitable for snapshots and diffs. */
export function serializeInvariantManifest(manifest: OperationInvariantManifest): string {
  return canonicalJsonString(manifest)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function collectDifferences(path: string, actual: unknown, expected: unknown, out: string[]): void {
  if (actual === undefined || expected === undefined) {
    if (actual !== expected) out.push(path)
    return
  }
  if (isPlainObject(actual) && isPlainObject(expected)) {
    const keys = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort(byText)
    for (const key of keys) collectDifferences(`${path}.${key}`, actual[key], expected[key], out)
    return
  }
  if (canonicalJsonString(actual) !== canonicalJsonString(expected)) out.push(path)
}

/**
 * Fails closed on an expected manifest the comparison cannot trust: the wrong shape, an entry that is not an object or
 * has no string id, two entries with one id, or a value canonical JSON rejects (a function, NaN, undefined in an array).
 */
function wellFormedExpectedEntries(expected: unknown): readonly InvariantManifestEntry[] {
  if (!isPlainObject(expected) || !isPlainObject(expected.framework) || !Array.isArray(expected.entries)) fail("expected invariant manifest is malformed: it must be an object with a framework object and an entries array. Fix: pass the manifest JSON that compileInvariantManifest produced.")
  try {
    canonicalJsonString(expected)
  } catch {
    fail("expected invariant manifest is malformed: it holds a value canonical JSON rejects (a function, NaN or undefined in an array). Fix: pass the manifest JSON that compileInvariantManifest produced.")
  }
  const ids = new Set<string>()
  for (const entry of expected.entries) {
    if (!isPlainObject(entry) || typeof entry.id !== "string") fail("expected invariant manifest is malformed: an entry is not an object with a string id. Fix: pass the manifest JSON that compileInvariantManifest produced.")
    if (ids.has(entry.id)) fail("expected invariant manifest is malformed: two entries share one id, so the comparison would be ambiguous. Fix: pass the manifest JSON that compileInvariantManifest produced, with unique entry ids.")
    ids.add(entry.id)
  }
  if (expected.manifestVersion !== INVARIANT_MANIFEST_VERSION) fail("expected invariant manifest version is unsupported, so it cannot be compared with the actual manifest. Fix: regenerate the stored manifest with this framework version.")
  return expected.entries as readonly InvariantManifestEntry[]
}

/**
 * Checks an actual manifest against a stored expected manifest (parsed JSON or the object itself). Opt-in: nothing
 * calls it at bootstrap. The error names entries and fields only, never values, policy conditions or input.
 */
export function assertInvariantManifest(actual: OperationInvariantManifest, expected: unknown): void {
  const expectedEntries = wellFormedExpectedEntries(expected)
  const expectedFramework = (expected as { readonly framework: unknown }).framework
  const differences: string[] = []
  collectDifferences("framework", actual.framework, expectedFramework, differences)
  const actualById = new Map(actual.entries.map(entry => [entry.id, entry] as const))
  const expectedById = new Map(expectedEntries.map(entry => [entry.id, entry] as const))
  for (const id of actualById.keys()) if (!expectedById.has(id)) differences.push(`${id}: entry added`)
  for (const [id, expectedEntry] of expectedById) {
    const actualEntry = actualById.get(id)
    if (actualEntry === undefined) {
      differences.push(`${id}: entry removed`)
      continue
    }
    const fields: string[] = []
    collectDifferences("", actualEntry, expectedEntry, fields)
    for (const field of fields) differences.push(`${id}${field}`)
  }
  if (differences.length > 0) {
    fail(`invariant manifest drift (${differences.length} ${differences.length === 1 ? "difference" : "differences"}):\n${differences.map(item => `- ${item}`).join("\n")}\nFix: review the listed differences, then fix the code or regenerate the stored manifest if the change is intended.`)
  }
}
