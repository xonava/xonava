import { ValidationError } from "../domain/errors"
import { validateExecutionScope } from "../domain/executionScope"
import { validateAdminPage } from "../domain/adminPaging"
import { MAX_JOB_PRUNE_LIMIT } from "../execution/jobRetention"
import { MAX_RETENTION_BATCHES } from "../execution/retentionRunner"
import { JOB_STATUSES } from "../execution/jobAdmin"
import { WORKFLOW_STATUSES } from "../workflow/workflowAdmin"
import { OUTBOX_DELIVERY_STATES } from "../events/durability/outboxAdmin"
import type { AdminAction, AdminActionName, AdminJobScope } from "./types"

/** Actions that change or delete state. Each needs `confirm: true`; the reads never do. */
export const DESTRUCTIVE_ADMIN_ACTIONS: readonly AdminActionName[] = Object.freeze([
  "jobs.retry", "jobs.cancel", "jobs.prune", "jobs.prune-progress",
  "workflows.retry", "workflows.cancel", "workflows.migrate", "workflows.prune-signals",
  "outbox.retry", "outbox.prune", "outbox.prune-table",
  "schema.apply",
  "workflows.prune-instances", "temporal.prune", "sequence.prune",
])

/** The prunes that accept `dryRun`: a dry run changes nothing, so it is a read and needs no confirmation. */
const DRY_RUN_ACTIONS: readonly AdminActionName[] = Object.freeze(["jobs.prune", "jobs.prune-progress", "workflows.prune-signals", "outbox.prune", "outbox.prune-table", "workflows.prune-instances", "temporal.prune", "sequence.prune"])

type Shape = { readonly required: readonly string[]; readonly optional: readonly string[] }
const PRUNE_OPTIONAL = ["limit", "maxBatches", "confirm"] as const
const SHAPES: Readonly<Record<AdminActionName, Shape>> = Object.freeze({
  "jobs.list": { required: [], optional: ["scope", "status", "jobType", "limit", "cursor", "includePayload"] },
  "jobs.get": { required: ["jobId"], optional: ["scope", "includePayload"] },
  "jobs.retry": { required: ["jobId"], optional: ["scope", "confirm"] },
  "jobs.cancel": { required: ["jobId"], optional: ["scope", "reason", "force", "confirm"] },
  "jobs.prune": { required: ["olderThanMs"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "jobs.prune-progress": { required: [], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "workflows.list": { required: [], optional: ["status", "workflowType", "workflowVersion", "scope", "limit", "cursor", "includeVariables"] },
  "workflows.get": { required: ["instanceId"], optional: ["includeVariables"] },
  "workflows.retry": { required: ["instanceId"], optional: ["confirm"] },
  "workflows.cancel": { required: ["instanceId"], optional: ["confirm"] },
  "workflows.migrate": { required: ["instanceId", "toVersion"], optional: ["confirm"] },
  "workflows.prune-signals": { required: ["olderThanMs"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "workflows.prune-instances": { required: ["olderThanMs"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "temporal.prune": { required: ["olderThanMs"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "sequence.prune": { required: ["name", "keepPeriods"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "outbox.list": { required: [], optional: ["state", "scopeId", "limit", "cursor", "includePayload"] },
  "outbox.get": { required: ["messageId", "scopeId"], optional: ["includePayload"] },
  "outbox.retry": { required: ["messageId", "scopeId"], optional: ["confirm"] },
  "outbox.prune": { required: ["publishedTtlMs"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "outbox.prune-table": { required: ["olderThanMs"], optional: [...PRUNE_OPTIONAL, "dryRun"] },
  "schema.status": { required: [], optional: ["domains"] },
  "schema.apply": { required: [], optional: ["domains", "confirm"] },
})

/** Whether an action changes or deletes data: it runs as a mutation (the authorizer must return a mutation plan) and needs `confirm: true`. */
export function isDestructiveAdminAction(action: AdminActionName | AdminAction): boolean {
  return typeof action === "string" ? DESTRUCTIVE_ADMIN_ACTIONS.includes(action) : DESTRUCTIVE_ADMIN_ACTIONS.includes(action.action) && !isDryRun(action)
}

/** Whether the action is a dry run: it reads nothing destructive, so it runs as a read. */
export function isDryRun(action: AdminAction): boolean {
  return DRY_RUN_ACTIONS.includes(action.action) && (action as { readonly dryRun?: boolean }).dryRun === true
}

export const ADMIN_ACTION_NAMES: readonly AdminActionName[] = Object.freeze(Object.keys(SHAPES) as AdminActionName[])

function invalid(message: string): never { throw new ValidationError(message) }

/** Runs a port-level validator and reports its refusal as a `ValidationError` (the input is the operator's, not configuration). */
function asValidation(check: () => unknown): void {
  try { check() } catch (error) { invalid(error instanceof Error ? error.message : "invalid value") }
}

function text(record: Record<string, unknown>, key: string, max = 512): string {
  const value = record[key]
  // eslint-disable-next-line no-control-regex
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) invalid(`${key} must be a non-empty string of at most ${max} characters without control characters`)
  return value
}

function flag(record: Record<string, unknown>, key: string): void {
  if (record[key] !== undefined && typeof record[key] !== "boolean") invalid(`${key} must be a boolean`)
}

function integer(record: Record<string, unknown>, key: string, min: number, max: number): void {
  const value = record[key]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(`${key} must be an integer from ${min} to ${max}`)
}

function oneOf(record: Record<string, unknown>, key: string, values: readonly string[]): void {
  if (typeof record[key] !== "string" || !values.includes(record[key])) invalid(`${key} must be one of ${values.join(", ")}`)
}

function jobScope(value: unknown): AdminJobScope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid("scope must be an object")
  const scope = value as Record<string, unknown>
  const keys = Object.keys(scope)
  if (scope.kind === "tenant" && keys.length === 2 && typeof scope.tenantId === "string" && scope.tenantId.length > 0) return { kind: "tenant", tenantId: scope.tenantId }
  if ((scope.kind === "platform" || scope.kind === "system") && keys.length === 1) return { kind: scope.kind }
  return invalid("scope must be { kind: \"tenant\", tenantId }, { kind: \"platform\" } or { kind: \"system\" }")
}

/**
 * Validates an operator action and returns a frozen, normalized copy. Fails closed with a `ValidationError`: an unknown action, an
 * unknown or missing field, a malformed value, or a destructive action without `confirm: true`. Retention windows are validated
 * again by the ports' own rules when the prune runs; this checks shape and bounds only.
 */
export function parseAdminAction(input: unknown): AdminAction {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return invalid("An admin action must be an object")
  const record = input as Record<string, unknown>
  const name = record.action
  if (typeof name !== "string" || !Object.hasOwn(SHAPES, name)) return invalid(`action must be one of ${ADMIN_ACTION_NAMES.join(", ")}`)
  const action = name as AdminActionName
  const shape = SHAPES[action]
  for (const key of Object.keys(record)) if (key !== "action" && !shape.required.includes(key) && !shape.optional.includes(key)) invalid(`${action} does not accept "${key}"`)
  for (const key of shape.required) if (record[key] === undefined) invalid(`${action} requires "${key}"`)
  for (const key of [...shape.required, ...shape.optional]) {
    if (record[key] === undefined) continue
    switch (key) {
      case "name": text(record, key, 200); break
      case "keepPeriods": integer(record, key, 1, 1000); break
      case "jobId": case "instanceId": case "messageId": case "jobType": case "workflowType": case "reason": text(record, key, key === "reason" ? 1024 : 512); break
      case "scopeId": text(record, key); break
      case "domains": {
        const names = record[key]
        if (!Array.isArray(names) || names.length === 0 || names.length > 100 || !names.every((name) => typeof name === "string" && /^[a-z][a-z-]{0,63}$/.test(name))) invalid("domains must be a list of 1 to 100 domain names (lowercase letters and hyphens)")
        break
      }
      case "cursor": asValidation(() => validateAdminPage({ cursor: record[key] as string })); break
      case "limit": if (action.includes("prune")) integer(record, key, 1, MAX_JOB_PRUNE_LIMIT); else asValidation(() => validateAdminPage({ limit: record[key] as number })); break
      case "workflowVersion": if (typeof record[key] !== "number" || !Number.isSafeInteger(record[key]) || record[key] < 1) invalid("workflowVersion must be a positive integer. Fix: pass the definition version number, for example 2"); break
      case "toVersion": integer(record, key, 1, Number.MAX_SAFE_INTEGER); break
      case "maxBatches": integer(record, key, 1, MAX_RETENTION_BATCHES); break
      case "olderThanMs": case "publishedTtlMs": integer(record, key, 1, Number.MAX_SAFE_INTEGER); break
      case "status": oneOf(record, key, action.startsWith("jobs.") ? JOB_STATUSES : WORKFLOW_STATUSES); break
      case "state": oneOf(record, key, OUTBOX_DELIVERY_STATES); break
      case "confirm": case "dryRun": case "force": case "includePayload": case "includeVariables": flag(record, key); break
      case "scope":
        if (action.startsWith("jobs.")) jobScope(record[key])
        else { try { validateExecutionScope(record[key]) } catch { invalid("scope must be a valid execution scope") } }
        break
    }
  }
  if (record.dryRun === true && record.confirm === true) invalid(`${action} was given both dryRun and confirm: a dry run changes nothing, so it takes no confirmation. Fix: pass one of them`)
  if (DESTRUCTIVE_ADMIN_ACTIONS.includes(action) && record.dryRun !== true && record.confirm !== true) invalid(`${action} changes or deletes data and needs explicit confirmation (confirm: true; CLI: --yes)`)
  const copy: Record<string, unknown> = { action }
  for (const key of Object.keys(record)) if (key !== "action" && record[key] !== undefined) copy[key] = key === "scope" && action.startsWith("workflows.") ? validateExecutionScope(record[key]) : key === "scope" ? jobScope(record[key]) : record[key]
  return Object.freeze(copy) as unknown as AdminAction
}
