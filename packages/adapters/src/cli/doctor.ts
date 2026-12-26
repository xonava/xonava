import type { AdminResult, OperationsConfig, SchemaStatusView } from "@xonava/core/admin"
import type { DatasourceCapabilities } from "@xonava/core/persistence"
import type { CursorSortIndexEntity } from "../drizzle-shared/cursorSortIndexes"
import type { DatabaseInspector } from "../explain/inspector"
import type { DeclaredQuery } from "../explain/explain"
import { checkDeclaredIndexes, checkFrameworkIndexes, checkRiskySettings, type DoctorSearch, declaredIndexTargets, frameworkIndexTargets, presentIndexes, type IndexTarget } from "./doctorIndexes"
import { canListWorkflowChildren, supportsWorkflowChildren } from "@xonava/core/workflow"

/**
 * What a project says about itself, beside its operations config (the config module's named export `project`). The config tells the CLI
 * how to reach the stores; this tells it what the project's code needs from them, so `doctor` can compare the two before a deploy.
 * Every field is optional: a check with nothing to compare reports `skip`, never `pass`.
 */
export interface DoctorProject {
  /** The features the application uses. Each needs its adapter or port in the operations config. */
  readonly features?: { readonly jobs?: boolean; readonly workflows?: boolean; readonly childWorkflows?: boolean; readonly outbox?: boolean }
  /** Entity descriptors (`defineEntity(...)` results): durable codec fields and the read classes their routes accept are compared with the provider. */
  readonly entities?: readonly DoctorEntity[]
  /** Operation runners (`createOperation(...)` results): the transaction guarantees they declare are compared with the provider. */
  readonly operations?: readonly DoctorOperation[]
  /** The read sources the application configured (as given to read model definitions); entity read classes must be provable by one of them. */
  /**
   * A read-only view of the live database (`createPgInspector`, `createMySqlInspector`, `createD1Inspector`). `doctor` uses it to
   * look for missing indexes and risky settings, `xonava explain` to plan `queries`. Without it those checks report `skip`.
   */
  readonly inspector?: DatabaseInspector
  /** The statements `xonava explain` plans: the application's own queries, each one plain read. */
  readonly queries?: readonly DeclaredQuery[]
  /** Entities (`defineDrizzleEntity` results) whose cursor sort on a text field needs the generated index. */
  readonly cursorEntities?: readonly CursorSortIndexEntity[]
  /** The search fields the application runs, with the kind of index each needs. */
  readonly searches?: readonly DoctorSearch[]
  /** The schema (MySQL: database) the framework's tables were migrated into, when it is not the one the connection resolves them to. */
  readonly frameworkSchema?: string
  readonly readSources?: readonly { readonly source: string; readonly capabilities: DatasourceCapabilities }[]
  /** PostgreSQL row level security (`pgRowSecurityProject(...)`): `doctor` checks roles and drift; `xonava rls` prints and compares the SQL. */
  readonly rowSecurity?: DoctorRowSecurity
}

export interface DoctorRowSecurity {
  sql(): Promise<string>
  diff(): Promise<readonly { readonly object: string; readonly problem: string }[]>
  check(): Promise<readonly DoctorCheck[]>
}

export interface DoctorEntity {
  readonly name: string
  readonly fields?: Readonly<Record<string, { readonly durableCodec?: string } | undefined>>
  readonly readConsistency?: Readonly<Partial<Record<"list" | "detail", { readonly allow: readonly string[] } | undefined>>>
}

export interface DoctorOperation {
  readonly key: string
  readonly definition: {
    readonly atomicity?: { readonly kind: string; readonly mode?: string; readonly savepoints?: boolean } | undefined
    readonly atomicBatch?: unknown
    readonly outbox?: { readonly required?: boolean } | undefined
  }
}

export type DoctorStatus = "pass" | "fail" | "skip"

export interface DoctorCheck {
  readonly id: string
  readonly title: string
  readonly status: DoctorStatus
  /** What was found. */
  readonly detail: string
  /** What to do about a failure. Present on every failed check. */
  readonly fix?: string
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[]
  readonly passed: number
  readonly failed: number
  readonly skipped: number
}

export interface DoctorInput {
  readonly config: OperationsConfig
  readonly project: DoctorProject
  /** Runs `schema.status` as an operator action: authorized by the application's policy like every other CLI read. */
  readonly status: () => Promise<AdminResult>
  /** The run's cancellation: an interrupted run is an interrupt, not a failed check. */
  readonly signal?: AbortSignal
}

const pass = (id: string, title: string, detail: string): DoctorCheck => ({ id, title, status: "pass", detail })
const fail = (id: string, title: string, detail: string, fix: string): DoctorCheck => ({ id, title, status: "fail", detail, fix })
const skip = (id: string, title: string, detail: string): DoctorCheck => ({ id, title, status: "skip", detail })

/** A failure message safe to print: one line, bounded. */
const oneLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300)

const isStatus = (value: unknown): value is SchemaStatusView => typeof value === "object" && value !== null && "state" in value && "pending" in value && "canApply" in value

/** The capability facts of the provider the checks compare against. */
function capabilitiesOf(config: OperationsConfig): { readonly dialect: string; readonly caps: Readonly<Record<string, unknown>> & { readonly execution?: Readonly<Record<string, { readonly status?: string } | undefined>> } } {
  const persistence = config.environment.persistence as unknown as { dialect?: unknown; capabilities?: unknown }
  return { dialect: typeof persistence.dialect === "string" ? persistence.dialect : "unknown", caps: (typeof persistence.capabilities === "object" && persistence.capabilities !== null ? persistence.capabilities : {}) as never }
}

/** The two schema checks and, when the schema is current, the domains this application selected. */
async function databaseAndSchema(input: DoctorInput): Promise<{ readonly checks: DoctorCheck[]; readonly domains?: readonly string[] }> {
  if (input.config.schema === undefined) {
    const fix = "Add `schema: createPgSchemaMigrator({ pool })` (or the MySQL or D1 migrator from @xonava/adapters/migrate) to the operations config."
    return { checks: [
      fail("database", "Database reachable", "the operations config has no schema migrator, so the database cannot be checked", fix),
      skip("schema", "Framework schema up to date", "needs the database check"),
    ] }
  }
  let result: AdminResult
  try { result = await input.status() } catch (error) {
    if (input.signal?.aborted === true) throw error
    const code = (error as { code?: unknown } | null)?.code
    if (code === "FORBIDDEN" || code === "UNAUTHORIZED" || code === "CAPABILITY_REQUIRED") {
      return { checks: [fail("database", "Database reachable", `the operator is not allowed to read the schema status (${oneLine(error)})`, "Allow the operator identity to run `schema.status` in the operations config's authorize policy."), skip("schema", "Framework schema up to date", "needs the database check")] }
    }
    return { checks: [fail("database", "Database reachable", `the schema status could not be read: ${oneLine(error)}`, "Check the connection settings, that the server is running and reachable from here, and the credentials."), skip("schema", "Framework schema up to date", "needs the database check")] }
  }
  if (!isStatus(result)) return { checks: [fail("database", "Database reachable", "the schema migrator returned something that is not a status", "Use a migrator from @xonava/adapters/migrate."), skip("schema", "Framework schema up to date", "needs the database check")] }
  const database = pass("database", "Database reachable", `${result.dialect}: the schema version could be read`)
  const status = result
  if (status.state === "current") {
    if (status.columns?.ok === false) return { checks: [database, fail("schema", "Framework schema up to date", `all ${status.migrations.length} migrations are recorded but the live columns differ from the shipped schema: ${status.columns.problem ?? "see `xonava migrate status`"}`, "Repair the named tables or columns, or restore them from the shipped migrations.")] }
    return { checks: [database, pass("schema", "Framework schema up to date", `all ${status.migrations.length} migrations are recorded`)], domains: status.domains.filter((domain) => domain.selected).map((domain) => domain.name) }
  }
  const fixes: Record<string, string> = {
    pending: "Run `xonava migrate apply --yes` (add `--dry-run` first to see the plan).",
    uninitialised: "Run `xonava migrate apply --yes` to create the framework schema.",
    unversioned: status.reason ?? "Record which migrations the database already ran.",
    ahead: "Upgrade @xonava/adapters to the version that ships these migrations; never apply older files over a newer schema.",
    adoptable: "Run `xonava migrate apply --yes` to record the tables of 0.14 as domains; the data is not touched.",
    outdated: status.reason ?? "Apply the migrations of 0.14 with @xonava/adapters 0.14 first.",
    conflict: status.reason ?? "Rename or remove the tables that are in the way.",
    inconsistent: status.reason ?? "Repair the schema version records by hand.",
  }
  return { checks: [database, fail("schema", "Framework schema up to date", `state ${status.state}${status.pending.length > 0 ? `; missing: ${status.pending.join(", ")}` : ""}${status.unknown.length > 0 ? `; unknown to this version: ${status.unknown.join(", ")}` : ""}`, fixes[status.state] ?? "Run `xonava migrate status`.")] }
}

function operatorWiring(config: OperationsConfig): DoctorCheck {
  const env = config.environment as unknown as { auditSink?: unknown; auditSinkFactory?: unknown }
  if (env.auditSink === undefined && env.auditSinkFactory === undefined) {
    return fail("audit", "Operator actions can be audited", "the operation environment has no audit sink or audit sink factory, so every command that changes data (including `migrate apply`) is refused", "Give createOperationContext an `auditSinkFactory` (the adapter's transactional audit sink).")
  }
  return pass("audit", "Operator actions can be audited", "the environment has an audit sink; changes are audited with the change")
}

function capabilityChecks(config: OperationsConfig, project: DoctorProject): DoctorCheck[] {
  const { dialect, caps } = capabilitiesOf(config)
  const title = "Provider capabilities cover the project"
  const operations = project.operations ?? []
  const entities = project.entities ?? []
  if (operations.length === 0 && entities.length === 0) return [skip("capabilities", title, "no entities or operations were given in the config module's `project` export")]
  const problems: { detail: string; fix: string }[] = []
  const interactive = caps.interactiveTransactions === true
  for (const entity of entities) {
    const codecs = Object.entries(entity.fields ?? {}).filter(([, field]) => typeof field?.durableCodec === "string").map(([name]) => name)
    if (codecs.length > 0 && caps.durableCodecs !== true) problems.push({ detail: `entity ${entity.name} has durable codec fields (${codecs.join(", ")}) but the ${dialect} provider does not declare durableCodecs`, fix: "Use a provider that applies durable codecs (the Drizzle providers declare it), or remove the codec fields." })
  }
  for (const operation of operations) {
    const atomicity = operation.definition.atomicity
    const batchFallback = operation.definition.atomicBatch !== undefined && caps.atomicBatch === true
    if (atomicity?.kind === "atomic-batch" && caps.atomicBatch !== true) problems.push({ detail: `operation ${operation.key} is an atomic batch but the ${dialect} provider declares no atomic batch`, fix: "Run it on a provider with atomic batches (D1), or make it a standard operation." })
    if (atomicity?.kind === "standard" && atomicity.mode === "required" && !interactive && !batchFallback) problems.push({ detail: `operation ${operation.key} requires a transaction but the ${dialect} provider declares no interactive transactions and the operation has no usable atomic-batch fallback`, fix: "Declare an `atomicBatch` fallback on the operation, or use a provider with interactive transactions." })
    if (atomicity?.savepoints === true && !(interactive && caps.execution?.["transaction.savepoint"]?.status === "proven")) problems.push({ detail: `operation ${operation.key} uses savepoints but the ${dialect} provider does not prove transaction.savepoint`, fix: "Use a provider that proves savepoints (PostgreSQL, MySQL), or remove `savepoints: true`." })
  }
  if (problems.length === 0) return [pass("capabilities", title, `${entities.length} entit${entities.length === 1 ? "y" : "ies"} and ${operations.length} operation${operations.length === 1 ? "" : "s"} checked against the ${dialect} provider`)]
  return problems.map((problem, index) => fail(index === 0 ? "capabilities" : `capabilities.${index + 1}`, title, problem.detail, problem.fix))
}

function readSourceCheck(project: DoctorProject): DoctorCheck {
  const title = "Read sources prove the read classes entities accept"
  const classes = new Map<string, Set<string>>()
  for (const entity of project.entities ?? []) for (const [route, policy] of Object.entries(entity.readConsistency ?? {})) for (const cls of policy?.allow ?? []) { const key = `${entity.name}.${route}`; (classes.get(key) ?? classes.set(key, new Set()).get(key)!).add(cls) }
  if (classes.size === 0) return skip("read-sources", title, "no entity declares a readConsistency policy")
  const sources = project.readSources
  if (sources === undefined) return skip("read-sources", title, "no `readSources` were given in the config module's `project` export")
  const unproven: string[] = []
  for (const [route, allowed] of classes) for (const cls of allowed) if (!sources.some((source) => source.capabilities.readConsistency.includes(cls as never))) unproven.push(`${route} allows ${cls}`)
  if (unproven.length === 0) return pass("read-sources", title, `${classes.size} read route polic${classes.size === 1 ? "y" : "ies"} are proven by ${sources.length} source${sources.length === 1 ? "" : "s"}`)
  return fail("read-sources", title, `no configured read source proves: ${unproven.join("; ")}`, "Add a read source (for example a replica with a lag port for bounded-stale) that proves the class, or remove it from the entity's `readConsistency.allow`.")
}

function featureChecks(config: OperationsConfig, project: DoctorProject): DoctorCheck[] {
  const features = project.features ?? {}
  const title = "Declared features have their adapters and ports"
  if (project.features === undefined && (project.operations ?? []).every((operation) => operation.definition.outbox?.required !== true)) return [skip("features", title, "no `features` were given in the config module's `project` export")]
  const problems: { detail: string; fix: string }[] = []
  const wanted = (name: keyof NonNullable<DoctorProject["features"]>): boolean => features[name] === true
  const bind = (group: "jobs" | "workflows" | "outbox"): Record<string, unknown> | undefined => {
    const binding = config[group]
    if (binding === undefined) return undefined
    try { return binding.bind(config.environment.persistence) as unknown as Record<string, unknown> } catch (error) { problems.push({ detail: `the ${group} ports cannot be built: ${oneLine(error)}`, fix: `Check the ${group} binding in the operations config.` }); return undefined }
  }
  const needs = (group: "jobs" | "workflows" | "outbox", label: string): Record<string, unknown> | undefined => {
    if (config[group] === undefined) { problems.push({ detail: `${label} are declared but the operations config has no \`${group}\` ports`, fix: `Add \`${group}: bindPgAdminPorts(...)\` (or the MySQL or D1 binding) to the operations config.` }); return undefined }
    return bind(group)
  }
  if (wanted("jobs")) needs("jobs", "jobs")
  if (wanted("workflows") || wanted("childWorkflows")) {
    const ports = needs("workflows", wanted("childWorkflows") ? "child workflows" : "workflows")
    if (wanted("childWorkflows") && ports !== undefined) {
      const store = ports.store as object | undefined
      if (store === undefined || !(canListWorkflowChildren(store) || supportsWorkflowChildren(store as never))) problems.push({ detail: "child workflows are declared but the workflow store does not support them", fix: "Use a workflow store of 0.8.0 or later (it implements `supportsChildWorkflows`), and apply the framework migrations." })
    }
  }
  if (wanted("outbox")) {
    needs("outbox", "the outbox")
    const env = config.environment as unknown as { outboxSinkFactory?: unknown }
    if (env.outboxSinkFactory === undefined) problems.push({ detail: "the outbox is declared but the operation environment has no `outboxSinkFactory`, so operations cannot enqueue events with their writes", fix: "Give createOperationContext an `outboxSinkFactory` (the adapter's transactional outbox sink)." })
  }
  for (const operation of project.operations ?? []) {
    if (operation.definition.outbox?.required === true && (config.environment as unknown as { outboxSinkFactory?: unknown }).outboxSinkFactory === undefined) problems.push({ detail: `operation ${operation.key} requires the outbox but the operation environment has no \`outboxSinkFactory\``, fix: "Give createOperationContext an `outboxSinkFactory`." })
  }
  const checked = (["jobs", "workflows", "childWorkflows", "outbox"] as const).filter(wanted)
  if (problems.length === 0) return [checked.length === 0 ? skip("features", title, "the project declares no feature that needs an adapter") : pass("features", title, `${checked.join(", ")} wired`)]
  return problems.map((problem, index) => fail(index === 0 ? "features" : `features.${index + 1}`, title, problem.detail, problem.fix))
}

/**
 * Checks a project's wiring and lists every check with its outcome and the fix for each failure. It is read-only: the one thing it
 * asks the database for is the schema status, through the operator's `schema.status` read; it never calls `schema.apply` and writes
 * nothing. A check with nothing to compare is `skip`, never `pass`.
 */
export async function runDoctor(input: DoctorInput): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [pass("config", "Operations config is valid", "the config module loaded and passed validation")]
  const schema = await databaseAndSchema(input)
  checks.push(...schema.checks, operatorWiring(input.config), ...capabilityChecks(input.config, input.project), readSourceCheck(input.project), ...featureChecks(input.config, input.project))
  checks.push(...await inspectorChecks(input, schema.domains))
  checks.push(...await rowSecurityChecks(input))
  return summarize(checks)
}

async function rowSecurityChecks(input: DoctorInput): Promise<readonly DoctorCheck[]> {
  const rowSecurity = input.project.rowSecurity
  if (rowSecurity === undefined) return []
  const title = "Row security"
  const { dialect } = capabilitiesOf(input.config)
  if (dialect !== "postgresql") return [fail("rls", title, `row security is declared but the provider is ${dialect}, which has none`, "Remove `project.rowSecurity`; row level security needs the PostgreSQL provider.")]
  try { return await rowSecurity.check() } catch (error) {
    if (input.signal?.aborted === true) throw error
    return [fail("rls", title, `it could not be checked: ${oneLine(error)}`, "Correct the policy or table declaration named in the message; it states the Fix.")]
  }
}

const INDEX_TITLES = ["Framework indexes are present", "Indexes for cursor sorts and search fields are present", "Database settings are safe"] as const

/** The generators refuse an entity they cannot index (a field that is not a column, a name too long); that is a failed check with the generator's own Fix, not a crash. */
function declaredChecks(inspector: DatabaseInspector, project: DoctorProject, names: ReadonlySet<string>): DoctorCheck[] {
  try { return checkDeclaredIndexes({ inspector, cursorEntities: project.cursorEntities ?? [], searches: project.searches ?? [] }, names) } catch (error) {
    return [fail("declared-indexes", INDEX_TITLES[1], `the indexes for the declared cursor sorts and search fields cannot be derived: ${oneLine(error)}`, "Correct the entity or search declaration named in the message; it states the Fix.")]
  }
}

/** A declaration the generators refuse has no index to look for; `declaredChecks` reports why. */
function declaredTargetsOrNone(inspector: DatabaseInspector, project: DoctorProject): readonly IndexTarget[] {
  try { return declaredIndexTargets({ inspector, cursorEntities: project.cursorEntities ?? [], searches: project.searches ?? [] }) } catch { return [] }
}

/** The checks that read the live catalog: missing indexes and risky settings. Each failure says what is wrong and how to fix it. */
async function inspectorChecks(input: DoctorInput, domains: readonly string[] | undefined): Promise<DoctorCheck[]> {
  const inspector = input.project.inspector
  const ids = ["framework-indexes", "declared-indexes", "settings"] as const
  if (inspector === undefined) return ids.map((id, index) => skip(id, INDEX_TITLES[index]!, "no `inspector` was given in the config module's `project` export"))
  let framework: ReadonlySet<string>
  let declared: ReadonlySet<string>
  let settings: Readonly<Record<string, string>>
  try {
    framework = await presentIndexes(inspector, frameworkIndexTargets(inspector.dialect, input.project.frameworkSchema, domains))
    declared = await presentIndexes(inspector, declaredTargetsOrNone(inspector, input.project))
    settings = await inspector.settings()
  } catch (error) {
    if (input.signal?.aborted === true) throw error
    return [fail("framework-indexes", INDEX_TITLES[0], `the database catalog could not be read: ${oneLine(error)}`, "Allow the application's database role to read the catalog (pg_indexes, information_schema.statistics, sqlite_master) and pg_settings or the server variables.")]
  }
  return [
    domains !== undefined ? checkFrameworkIndexes(inspector, framework, domains) : skip("framework-indexes", INDEX_TITLES[0], "needs the framework schema check to pass"),
    ...declaredChecks(inspector, input.project, declared),
    ...checkRiskySettings(inspector, settings),
  ]
}

export function summarize(checks: readonly DoctorCheck[]): DoctorReport {
  return { checks, passed: checks.filter((c) => c.status === "pass").length, failed: checks.filter((c) => c.status === "fail").length, skipped: checks.filter((c) => c.status === "skip").length }
}

/** The report a doctor run prints when the config module itself cannot be loaded. */
export function configFailureReport(error: unknown): DoctorReport {
  return summarize([
    fail("config", "Operations config is valid", oneLine(error), "Fix the config module named by --config (or XONAVA_CONFIG): it must default-export defineOperationsConfig(...) or a function returning it."),
    skip("database", "Database reachable", "needs a valid config"),
    skip("schema", "Framework schema up to date", "needs a valid config"),
  ])
}
