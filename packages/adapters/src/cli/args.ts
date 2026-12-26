import { parseArgs } from "node:util"
import type { AdminActionName } from "@xonava/core/admin"
import { AUDIT_COMMANDS, parseAuditCommand, type AuditCommand } from "./auditChain"
import { parseScaffoldCommand, SCAFFOLD_USAGE, type ScaffoldCommand } from "./starter/command"
import { parseSecretsCommand, SECRETS_USAGE, type SecretsCommand } from "./secrets"

/** A command line the operator got wrong: reported with the usage exit code, never run. */
export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = "UsageError" }
}

type FlagName =
  | "status" | "type" | "scope" | "scope-id" | "limit" | "cursor" | "include-payload" | "include-variables"
  | "yes" | "force" | "reason" | "older-than" | "ttl" | "max-batches" | "to-version" | "version" | "dry-run" | "keep-periods" | "min-rows" | "from" | "slow-ms" | "domains"

interface CommandSpec {
  readonly action: AdminActionName
  /** Names of the positional arguments, in order; every one is required. */
  readonly positionals: readonly string[]
  readonly flags: readonly FlagName[]
  readonly summary: string
}

const PRUNE_FLAGS = ["limit", "max-batches", "yes", "dry-run"] as const
const COMMANDS: Readonly<Record<string, Readonly<Record<string, CommandSpec>>>> = {
  jobs: {
    list: { action: "jobs.list", positionals: [], flags: ["status", "type", "scope", "limit", "cursor", "include-payload"], summary: "List jobs, newest first" },
    get: { action: "jobs.get", positionals: ["job-id"], flags: ["scope", "include-payload"], summary: "Show one job" },
    retry: { action: "jobs.retry", positionals: ["job-id"], flags: ["scope", "yes"], summary: "Requeue a failed or dead-lettered job" },
    cancel: { action: "jobs.cancel", positionals: ["job-id"], flags: ["scope", "reason", "force", "yes"], summary: "Cancel a job that has not finished" },
    prune: { action: "jobs.prune", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete finished jobs older than a window" },
    "prune-progress": { action: "jobs.prune-progress", positionals: [], flags: PRUNE_FLAGS, summary: "Delete job progress rows of finished jobs" },
  },
  workflows: {
    list: { action: "workflows.list", positionals: [], flags: ["status", "type", "version", "scope", "limit", "cursor", "include-variables"], summary: "List workflow instances" },
    get: { action: "workflows.get", positionals: ["instance-id"], flags: ["include-variables"], summary: "Show one workflow instance" },
    retry: { action: "workflows.retry", positionals: ["instance-id"], flags: ["yes"], summary: "Retry the compensation of a compensation_failed instance" },
    cancel: { action: "workflows.cancel", positionals: ["instance-id"], flags: ["yes"], summary: "Cancel a workflow instance" },
    migrate: { action: "workflows.migrate", positionals: ["instance-id"], flags: ["to-version", "yes"], summary: "Move an instance to a newer definition version through its upcasters" },
    "prune-instances": { action: "workflows.prune-instances", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete finished workflow instances older than a window, children first" },
    "prune-signals": { action: "workflows.prune-signals", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete settled signal receipts" },
  },
  outbox: {
    list: { action: "outbox.list", positionals: [], flags: ["status", "scope-id", "limit", "cursor", "include-payload"], summary: "List outbox deliveries" },
    get: { action: "outbox.get", positionals: ["message-id"], flags: ["scope-id", "include-payload"], summary: "Show one outbox delivery" },
    retry: { action: "outbox.retry", positionals: ["message-id"], flags: ["scope-id", "yes"], summary: "Requeue a dead-lettered delivery" },
    prune: { action: "outbox.prune", positionals: [], flags: ["ttl", ...PRUNE_FLAGS], summary: "Delete published delivery records older than a window" },
    "prune-table": { action: "outbox.prune-table", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete delivered rows of the outbox table" },
  },
  temporal: {
    prune: { action: "temporal.prune", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete temporal history that a snapshot older than the window makes unreachable" },
  },
  sequence: {
    prune: { action: "sequence.prune", positionals: ["name"], flags: ["keep-periods", ...PRUNE_FLAGS], summary: "Delete the closed periods of a resetting sequence, keeping the last periods" },
  },
  migrate: {
    status: { action: "schema.status", positionals: [], flags: ["domains"], summary: "List the framework's schema migrations and which are applied" },
    apply: { action: "schema.apply", positionals: [], flags: ["domains", "yes", "dry-run"], summary: "Create the framework tables that are missing" },
  },
}

export interface CliGlobals {
  readonly config: string | undefined
  readonly json: boolean
  readonly timeoutMs: number | undefined
}

export type ParsedCommand =
  | { readonly kind: "help"; readonly text: string }
  | {
    readonly kind: "run"; readonly globals: CliGlobals; readonly action: Readonly<Record<string, unknown>>
    /** `dry-run`: the action is a read that reports what `migrate apply` would do; nothing is applied. */
    readonly presentation?: "dry-run"
  }
  | { readonly kind: "doctor"; readonly globals: CliGlobals }
  | { readonly kind: "explain"; readonly globals: CliGlobals; readonly minRows: number | undefined; readonly from?: string; readonly slowMs?: number }
  | { readonly kind: "openapi-diff"; readonly globals: CliGlobals; readonly base: string; readonly next: string }
  | { readonly kind: "audit"; readonly globals: CliGlobals; readonly command: AuditCommand }
  /** `init` and `generate`: they create files in a directory and need no operations config. */
  | { readonly kind: "scaffold"; readonly command: ScaffoldCommand }
  | { readonly kind: "rls"; readonly globals: CliGlobals; readonly command: "sql" | "diff" }
  /** `secrets`: the local encrypted file; it needs no operations config. */
  | { readonly kind: "secrets"; readonly command: SecretsCommand }

const OPTIONS = {
  config: { type: "string" }, json: { type: "boolean" }, timeout: { type: "string" }, help: { type: "boolean", short: "h" },
  status: { type: "string" }, type: { type: "string" }, scope: { type: "string" }, "scope-id": { type: "string" },
  limit: { type: "string" }, cursor: { type: "string" }, "include-payload": { type: "boolean" }, "include-variables": { type: "boolean" },
  yes: { type: "boolean" }, force: { type: "boolean" }, reason: { type: "string" }, "older-than": { type: "string" }, ttl: { type: "string" }, "max-batches": { type: "string" }, "keep-periods": { type: "string" }, "min-rows": { type: "string" }, from: { type: "string" }, "slow-ms": { type: "string" }, "to-version": { type: "string" }, version: { type: "string" },
  "dry-run": { type: "boolean" }, anchors: { type: "string" }, out: { type: "string" }, domains: { type: "string" },
} as const
const GLOBAL_FLAGS: readonly string[] = ["config", "json", "timeout", "help"]

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** Parses `500ms`, `30s`, `15m`, `2h` or `7d`. A bare number is refused: the unit is part of the intent. */
export function parseDuration(text: string, flag: string): number {
  const match = /^(\d{1,15})(ms|s|m|h|d)$/.exec(text)
  const value = match === null ? Number.NaN : Number(match[1]) * UNITS[match[2]!]!
  if (!Number.isSafeInteger(value) || value < 1) throw new UsageError(`--${flag} must be a positive duration such as 500ms, 30s, 15m, 2h or 7d`)
  return value
}

function parseCount(text: string, flag: string): number {
  if (!/^\d{1,15}$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1) throw new UsageError(`--${flag} must be a positive integer`)
  return Number(text)
}

/** Job scope: `tenant:<id>`, `platform` or `system`. */
function jobScope(text: string): Record<string, unknown> {
  if (text === "platform" || text === "system") return { kind: text }
  const match = /^tenant:(.+)$/.exec(text)
  if (match === null) throw new UsageError("--scope must be tenant:<id>, platform or system")
  return { kind: "tenant", tenantId: match[1] }
}

/** Execution scope: `tenant:<id>`, `platform:<key>`, `system:<key>` or `application:<key>`. */
function executionScope(text: string): Record<string, unknown> {
  const match = /^(tenant|platform|system|application):(.+)$/.exec(text)
  if (match === null) throw new UsageError("--scope must be tenant:<id>, platform:<key>, system:<key> or application:<key>")
  const field = { tenant: "tenantId", platform: "platformKey", system: "systemKey", application: "applicationKey" }[match[1]!]!
  return { kind: match[1], [field]: match[2] }
}

export function usage(): string {
  const lines = [
    "Usage: xonava [--config <module>] [--json] [--timeout <duration>] <group> <command> [arguments] [flags]",
    "",
    "Runs operator actions against the application's own stores, as an operation: the application's authorization decides and the action is audited.",
    "",
    "Global flags:",
    "  --config <module>    Operations config module (default export: defineOperationsConfig(...)); or set XONAVA_CONFIG",
    "  --json               One JSON document on stdout instead of text",
    "  --timeout <duration> Deadline of the action, such as 30s or 5m (default: the config's defaultTimeoutMs, else 60s)",
    "  --yes                Confirms an action that changes or deletes data (required for every command marked [confirm])",
    "  --dry-run            migrate apply and every prune: report what would run (a prune: how many rows it would delete, 10,000 or more at most) and change nothing (no --yes needed)",
    "  --domains <names>    migrate: only these domains and the ones they need, such as jobs,audit (default: the migrator's domains, else all)",
    "",
    "Commands:",
  ]
  for (const [group, commands] of Object.entries(COMMANDS)) {
    for (const [name, spec] of Object.entries(commands)) {
      const confirm = spec.flags.includes("yes") && !spec.flags.includes("dry-run") ? " [confirm]" : spec.flags.includes("dry-run") ? " [confirm unless --dry-run]" : ""
      lines.push(`  ${`${group} ${name} ${spec.positionals.map((p) => `<${p}>`).join(" ")}`.trim().padEnd(28)} ${spec.summary}${confirm}`)
    }
  }
  for (const [name, spec] of Object.entries(AUDIT_COMMANDS)) lines.push(`  ${`audit ${name}`.padEnd(28)} ${spec.summary}`)
  lines.push(`  ${"rls sql".padEnd(28)} Print the PostgreSQL row level security script generated from the current policies (changes nothing)`)
  lines.push(`  ${"rls diff".padEnd(28)} Compare the database with that script; exit 9 when they differ`)
  lines.push(`  ${"doctor".padEnd(28)} Check the project's wiring: database, framework schema, provider capabilities, adapters (read-only)`)
  lines.push(`  ${"explain".padEnd(28)} Plan the project's declared queries and flag full scans with the index that would fix them (read-only; --min-rows <n>; --from <file> plans recorded query shapes, --slow-ms <n>)`)
  lines.push(`  ${"openapi diff <base> <next>".padEnd(28)} Compare two OpenAPI JSON documents; exit 9 when the next one breaks a client (needs no --config)`)
  lines.push(`  ${"secrets <command>".padEnd(28)} Set, list, prune and rekey the local encrypted secrets file (needs no --config; see xonava secrets --help)`)
  lines.push("", "Exit codes: 0 ok, 1 failure, 2 usage or validation, 3 denied, 4 not found, 5 not applied or conflict, 6 configuration, 7 timeout, 8 committed but failed, 9 findings (full scans, breaking changes), 130 interrupted")
  return lines.join("\n")
}

/** Parses a command line into the validated-shape of a core admin action; the core parser validates it again. */
export function parseCommandLine(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): ParsedCommand {
  if (argv[0] === "init" || argv[0] === "generate") {
    const scaffold = parseScaffoldCommand(argv)
    return scaffold === "help" ? { kind: "help", text: SCAFFOLD_USAGE } : { kind: "scaffold", command: scaffold }
  }
  if (argv[0] === "secrets") {
    const secrets = parseSecretsCommand(argv, env, (text) => parseDuration(text, "timeout"))
    return secrets === "help" ? { kind: "help", text: SECRETS_USAGE } : { kind: "secrets", command: secrets }
  }
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>
  try { parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true }) } catch (error) { throw new UsageError(`The command line was refused: ${error instanceof Error ? error.message : "Invalid command line"} Fix: run xonava --help to see the accepted options.`) }
  const { values, positionals } = parsed
  if (values.help === true || positionals.length === 0) return { kind: "help", text: usage() }
  const [group, name, ...rest] = positionals
  if (group === "secrets") throw new UsageError("secrets takes its own flags, so it comes first. Fix: run xonava secrets <command> [flags].")
  if (group === "audit") return { kind: "audit", globals: globalsOf(values, env), command: parseAuditCommand(positionals, values, GLOBAL_FLAGS, parseCount) }
  if (group === "rls") {
    if ((name !== "sql" && name !== "diff") || rest.length !== 0) throw new UsageError("rls takes the command sql or diff. Fix: run xonava rls sql or xonava rls diff.")
    for (const flag of Object.keys(values)) if (!GLOBAL_FLAGS.includes(flag)) throw new UsageError(`--${flag} does not apply to rls ${name}, which changes nothing. Fix: remove --${flag}.`)
    return { kind: "rls", globals: globalsOf(values, env), command: name }
  }
  if (group === "doctor") {
    if (positionals.length !== 1) throw new UsageError("doctor takes no arguments, because it checks the whole configuration. Fix: run xonava doctor with only the global flags.")
    for (const flag of Object.keys(values)) if (!GLOBAL_FLAGS.includes(flag)) throw new UsageError(`--${flag} does not apply to doctor, which only reads the configuration. Fix: remove --${flag} from the doctor command.`)
    return { kind: "doctor", globals: globalsOf(values, env) }
  }
  if (group === "explain") {
    if (positionals.length !== 1) throw new UsageError("explain takes no arguments, because it plans every query the project declares. Fix: run xonava explain with only flags.")
    for (const flag of Object.keys(values)) if (!GLOBAL_FLAGS.includes(flag) && !["min-rows", "from", "slow-ms"].includes(flag)) throw new UsageError(`--${flag} does not apply to explain, which only reads. Fix: remove --${flag} from the explain command.`)
    if (values["slow-ms"] !== undefined && values.from === undefined) throw new UsageError("--slow-ms selects recorded statements, so it needs --from. Fix: pass --from <file>, or remove --slow-ms.")
    return { kind: "explain", globals: globalsOf(values, env), minRows: values["min-rows"] === undefined ? undefined : parseCount(values["min-rows"], "min-rows"), ...(values.from === undefined ? {} : { from: String(values.from) }), ...(values["slow-ms"] === undefined ? {} : { slowMs: parseCount(String(values["slow-ms"]), "slow-ms") }) }
  }
  if (group === "openapi") {
    if (name !== "diff" || rest.length !== 2) throw new UsageError("openapi takes the command diff and two documents. Fix: run xonava openapi diff <base> <next>.")
    for (const flag of Object.keys(values)) if (flag !== "json" && flag !== "help") throw new UsageError(`--${flag} does not apply to openapi diff. Fix: remove --${flag}; only --json is accepted.`)
    return { kind: "openapi-diff", globals: globalsOf(values, env), base: rest[0]!, next: rest[1]! }
  }
  const spec = group === undefined || name === undefined ? undefined : Object.hasOwn(COMMANDS, group) ? COMMANDS[group]![name] : undefined
  if (spec === undefined || !Object.hasOwn(COMMANDS[group!]!, name!)) throw new UsageError(`Unknown command "${positionals.slice(0, 2).join(" ")}" is not a xonava command, so nothing was run. Fix: run xonava --help to list the commands.`)
  if (rest.length !== spec.positionals.length) throw new UsageError(`${group} ${name} was given the wrong number of arguments. Fix: pass ${spec.positionals.length === 0 ? "no arguments" : spec.positionals.map((p) => `<${p}>`).join(" ")}.`)
  const allowed = new Set<string>([...GLOBAL_FLAGS, ...spec.flags])
  for (const flag of Object.keys(values)) if (!allowed.has(flag)) throw new UsageError(`--${flag} does not apply to ${group} ${name}. Fix: remove --${flag}, or run xonava --help to see its flags.`)

  const text = (flag: FlagName): string | undefined => values[flag] as string | undefined
  const action: Record<string, unknown> = { action: spec.action }
  const set = (key: string, value: unknown) => { if (value !== undefined) action[key] = value }
  const [first] = rest
  switch (spec.action) {
    case "jobs.get": case "jobs.retry": case "jobs.cancel": set("jobId", first); break
    case "workflows.get": case "workflows.retry": case "workflows.cancel": case "workflows.migrate": set("instanceId", first); break
    case "outbox.get": case "outbox.retry": set("messageId", first); break
    case "sequence.prune": set("name", first); break
    default: break
  }
  set("status", spec.action.startsWith("outbox.") ? undefined : text("status")); set("jobType", spec.action.startsWith("jobs.") ? text("type") : undefined)
  set("workflowType", spec.action.startsWith("workflows.") ? text("type") : undefined)
  if (text("version") !== undefined) set("workflowVersion", parseCount(text("version")!, "version"))
  set("state", spec.action.startsWith("outbox.") ? text("status") : undefined)
  const scope = text("scope")
  if (scope !== undefined) set("scope", spec.action.startsWith("jobs.") ? jobScope(scope) : executionScope(scope))
  set("scopeId", text("scope-id")); set("cursor", text("cursor"))
  if (text("limit") !== undefined) set("limit", parseCount(text("limit")!, "limit"))
  if (text("max-batches") !== undefined) set("maxBatches", parseCount(text("max-batches")!, "max-batches"))
  if (text("to-version") !== undefined) set("toVersion", parseCount(text("to-version")!, "to-version"))
  if (text("older-than") !== undefined) set("olderThanMs", parseDuration(text("older-than")!, "older-than"))
  if (text("ttl") !== undefined) set("publishedTtlMs", parseDuration(text("ttl")!, "ttl"))
  if (text("keep-periods") !== undefined) set("keepPeriods", parseCount(text("keep-periods")!, "keep-periods"))
  set("reason", text("reason"))
  set("domains", text("domains")?.split(",").map((name) => name.trim()))
  for (const [flag, key] of [["include-payload", "includePayload"], ["include-variables", "includeVariables"], ["force", "force"]] as const) if (values[flag] === true) action[key] = true
  const globals = globalsOf(values, env)
  // A dry run is a read of the status: it asks the core for nothing that changes data, so it needs no confirmation and cannot apply.
  if (values["dry-run"] === true && spec.action === "schema.apply") return { kind: "run", globals, action: Object.freeze({ ...action, action: "schema.status" }), presentation: "dry-run" }
  // A prune dry run is the same action asked to change nothing: the core validates it as the real run and reports its bounds.
  if (values["dry-run"] === true) { if (values.yes === true) throw new UsageError(`${group} ${name} was given both --dry-run and --yes. A dry run changes nothing, so it takes no confirmation. Fix: pass one of them.`); action.dryRun = true; return { kind: "run", globals, action: Object.freeze(action) } }
  // Only an explicit --yes confirms; the core refuses a destructive action without it, whatever this layer passes.
  if (spec.flags.includes("yes")) action.confirm = values.yes === true
  return { kind: "run", globals, action: Object.freeze(action) }
}

function globalsOf(values: { readonly config?: string | undefined; readonly json?: boolean | undefined; readonly timeout?: string | undefined }, env: Readonly<Record<string, string | undefined>>): CliGlobals {
  return { config: values.config ?? env.XONAVA_CONFIG, json: values.json === true, timeoutMs: values.timeout === undefined ? undefined : parseDuration(values.timeout, "timeout") }
}
