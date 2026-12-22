import { parseArgs } from "node:util"
import type { AdminActionName } from "@xonava/core/admin"
import { AUDIT_COMMANDS, parseAuditCommand, type AuditCommand } from "./auditChain"

/** A command line the operator got wrong: reported with the usage exit code, never run. */
export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = "UsageError" }
}

type FlagName =
  | "status" | "type" | "scope" | "scope-id" | "limit" | "cursor" | "include-payload" | "include-variables"
  | "yes" | "force" | "reason" | "older-than" | "ttl" | "max-batches" | "to-version" | "version" | "dry-run"

interface CommandSpec {
  readonly action: AdminActionName
  /** Names of the positional arguments, in order; every one is required. */
  readonly positionals: readonly string[]
  readonly flags: readonly FlagName[]
  readonly summary: string
}

const PRUNE_FLAGS = ["limit", "max-batches", "yes"] as const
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
    "prune-signals": { action: "workflows.prune-signals", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete settled signal receipts" },
  },
  outbox: {
    list: { action: "outbox.list", positionals: [], flags: ["status", "scope-id", "limit", "cursor", "include-payload"], summary: "List outbox deliveries" },
    get: { action: "outbox.get", positionals: ["message-id"], flags: ["scope-id", "include-payload"], summary: "Show one outbox delivery" },
    retry: { action: "outbox.retry", positionals: ["message-id"], flags: ["scope-id", "yes"], summary: "Requeue a dead-lettered delivery" },
    prune: { action: "outbox.prune", positionals: [], flags: ["ttl", ...PRUNE_FLAGS], summary: "Delete published delivery records older than a window" },
    "prune-table": { action: "outbox.prune-table", positionals: [], flags: ["older-than", ...PRUNE_FLAGS], summary: "Delete delivered rows of the outbox table" },
  },
  migrate: {
    status: { action: "schema.status", positionals: [], flags: [], summary: "List the framework's schema migrations and which are applied" },
    apply: { action: "schema.apply", positionals: [], flags: ["yes", "dry-run"], summary: "Apply the missing framework schema migrations, in order" },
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
  | { readonly kind: "audit"; readonly globals: CliGlobals; readonly command: AuditCommand }

const OPTIONS = {
  config: { type: "string" }, json: { type: "boolean" }, timeout: { type: "string" }, help: { type: "boolean", short: "h" },
  status: { type: "string" }, type: { type: "string" }, scope: { type: "string" }, "scope-id": { type: "string" },
  limit: { type: "string" }, cursor: { type: "string" }, "include-payload": { type: "boolean" }, "include-variables": { type: "boolean" },
  yes: { type: "boolean" }, force: { type: "boolean" }, reason: { type: "string" }, "older-than": { type: "string" }, ttl: { type: "string" }, "max-batches": { type: "string" }, "to-version": { type: "string" }, version: { type: "string" },
  "dry-run": { type: "boolean" }, anchors: { type: "string" }, out: { type: "string" },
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
    "  --dry-run            migrate apply only: report what would be applied and change nothing (no --yes needed)",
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
  lines.push(`  ${"doctor".padEnd(28)} Check the project's wiring: database, framework schema, provider capabilities, adapters (read-only)`)
  lines.push("", "Exit codes: 0 ok, 1 failure, 2 usage or validation, 3 denied, 4 not found, 5 not applied or conflict, 6 configuration, 7 timeout, 8 committed but failed, 130 interrupted")
  return lines.join("\n")
}

/** Parses a command line into the validated-shape of a core admin action; the core parser validates it again. */
export function parseCommandLine(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): ParsedCommand {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>
  try { parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true }) } catch (error) { throw new UsageError(`The command line was refused: ${error instanceof Error ? error.message : "Invalid command line"} Fix: run xonava --help to see the accepted options.`) }
  const { values, positionals } = parsed
  if (values.help === true || positionals.length === 0) return { kind: "help", text: usage() }
  const [group, name, ...rest] = positionals
  if (group === "audit") return { kind: "audit", globals: globalsOf(values, env), command: parseAuditCommand(positionals, values, GLOBAL_FLAGS, parseCount) }
  if (group === "doctor") {
    if (positionals.length !== 1) throw new UsageError("doctor takes no arguments, because it checks the whole configuration. Fix: run xonava doctor with only the global flags.")
    for (const flag of Object.keys(values)) if (!GLOBAL_FLAGS.includes(flag)) throw new UsageError(`--${flag} does not apply to doctor, which only reads the configuration. Fix: remove --${flag} from the doctor command.`)
    return { kind: "doctor", globals: globalsOf(values, env) }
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
  set("reason", text("reason"))
  for (const [flag, key] of [["include-payload", "includePayload"], ["include-variables", "includeVariables"], ["force", "force"]] as const) if (values[flag] === true) action[key] = true
  const globals = globalsOf(values, env)
  // A dry run is a read of the status: it asks the core for nothing that changes data, so it needs no confirmation and cannot apply.
  if (values["dry-run"] === true) return { kind: "run", globals, action: Object.freeze({ action: "schema.status" }), presentation: "dry-run" }
  // Only an explicit --yes confirms; the core refuses a destructive action without it, whatever this layer passes.
  if (spec.flags.includes("yes")) action.confirm = values.yes === true
  return { kind: "run", globals, action: Object.freeze(action) }
}

function globalsOf(values: { readonly config?: string | undefined; readonly json?: boolean | undefined; readonly timeout?: string | undefined }, env: Readonly<Record<string, string | undefined>>): CliGlobals {
  return { config: values.config ?? env.XONAVA_CONFIG, json: values.json === true, timeoutMs: values.timeout === undefined ? undefined : parseDuration(values.timeout, "timeout") }
}
