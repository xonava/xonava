import { ConfigurationError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../domain/errors"
import type { ExecutionIdentity } from "../domain/principal"
import type { RequestContext } from "../domain/requestContext"
import { freezeRequestContext } from "../domain/requestContext"
import type { AbacWriteEnforcer } from "../security/abac"
import type { AuthorizationFactRevalidator } from "../security/authorizationFacts"
import { principalRestriction } from "../domain/principalRestriction"
import { toValidationSchema } from "../domain/schemaValidation"
import { Predicate, type PredicateNode } from "../domain/predicate"
import type { FieldEncryption } from "../encryption/fieldEncryption"
import { encryptedFieldsOf } from "../encryption/declaration"
import { classifyAuditValue, hasCredentialKey } from "../events/durability/audit"
import { resolveAuditReason } from "../events/durability/auditReason"
import { issueApplyGrant, markApprovalServiceDefinition } from "../operation/applyGrant"
import { assertRequiredApprovals, type ApprovalTarget, type OperationApprovalConfig } from "../operation/approvalDefinition"
import { authorizeOperation } from "../operation/authorizationPlanEnforcement"
import type { AnyOperationRunner } from "../operation/invariantManifest"
import { createOperation, type OperationRunner } from "../operation/createOperation"
import type { AuthorizationOperationContext, PreparationOperationContext } from "../operation/operationContext"
import type { MutationOperationContext } from "../operation/operationContext"
import type { AtomicBatchPreparationContext, AuthorizationDecision, OperationDefinition } from "../operation/operationDefinition"
import { runComposedOperation } from "../operation/operationPipeline"
import type { OperationEnvironment } from "../operation/operationRunContext"
import { validateOperationDefinition } from "../operation/validateOperationDefinition"
import { AuditSinkMissingError } from "../domain/errors"
import { auditCommand, type AtomicBatchCheckCommand } from "../persistence/atomicBatchCommands"
import type { PersistenceProvider, ReadOnlyPersistenceProvider } from "../persistence/provider"
import { createUnrestrictedMutationPlan } from "../security/authorizedExecutionPlan"
import { createDurableExecutionAuthority, decodeDurableExecutionAuthority, encodeDurableExecutionAuthority, resolveRunAuthority, type ExecutionAuthorityRevalidator } from "../security/durableExecutionAuthority"
import { canonicalJsonString } from "../serialization/canonicalJson"
import { sha256Hex } from "../serialization/sha256"
import {
  APPROVAL_CONTENTION, APPROVAL_DECISION_ENTITY, APPROVAL_ENTITY, APPROVAL_WRITABLE_FIELDS, approvalCommands, writeApprovals,
  type ApprovalDecisionRecord, type ApprovalRecord, type ApprovalStatus, type ApprovalWrite, type StoredApprover,
} from "./records"

const DEFAULT_PAGE_SIZE = 25

export type ApprovalAction = "propose" | "approve" | "reject" | "withdraw" | "apply" | "read"

export const DEFAULT_APPROVAL_PAYLOAD_BYTES = 65_536
const MAX_PAGE_SIZE = 100
const RETRIES = 12

export interface ApprovalDecisionView {
  readonly approverId: string
  readonly decision: "approve" | "reject"
  readonly reason?: string
  readonly decidedAt: string
}

export interface ApprovalView {
  readonly id: string
  readonly operationKey: string
  readonly definitionVersion: number
  readonly status: ApprovalStatus
  readonly proposerId: string
  readonly target: ApprovalTarget
  readonly requiredApprovals: number
  /** What an approver sends back to say which input they reviewed. */
  readonly inputDigest: string
  readonly createdAt: string
  readonly expiresAt: string
}

/** `get` adds what an approver reviews: the held input and the decisions so far. */
export interface ApprovalDetail extends ApprovalView {
  readonly input: unknown
  readonly decisions: readonly ApprovalDecisionView[]
}

export interface ApprovalAuthorizationArgs {
  readonly action: ApprovalAction
  readonly operation: AuthorizationOperationContext
  /** The held operation; absent for `list`. */
  readonly operationKey?: string
  /** The proposal being acted on; absent for `propose` and `list`. */
  readonly approval?: ApprovalView
}

export interface ResolveApprovalIdentityArgs {
  /** The stored identity of the proposer or of one approver. */
  readonly identity: ExecutionIdentity
  readonly tenantId: string
  readonly operationKey: string
  readonly purpose: "proposer" | "approver"
}

/** What `resolveIdentity` answers for one stored identity. */
export interface ResolvedApprovalIdentity {
  /** A request context of that identity in the proposal's tenant. */
  readonly request: RequestContext
  /** That identity's attribute policies, or an explicit `null`: the application uses none. A missing key is refused. */
  readonly enforceAbac: AbacWriteEnforcer | null
  /** Revalidates the dynamic facts of that identity's authorization. */
  readonly authorizationFactRevalidator?: AuthorizationFactRevalidator
}

export interface ApprovalServiceOptions {
  /** The operations that may be proposed. */
  readonly operations: readonly OperationDefinition<never, unknown>[] | readonly unknown[]
  /** Who may propose, approve, reject, withdraw, apply and read. */
  readonly authorize: (args: ApprovalAuthorizationArgs) => Promise<AuthorizationDecision | boolean> | AuthorizationDecision | boolean
  /**
   * A stored identity with the rights it has NOW, or null when it has none (removed, suspended). Applying authorizes the
   * proposer and every counted approver again with these values only; nothing bound to the caller who applies reaches them.
   */
  readonly resolveIdentity: (args: ResolveApprovalIdentityArgs) => Promise<ResolvedApprovalIdentity | null> | ResolvedApprovalIdentity | null
  /**
   * Asked again about every API key that proposed or approved, when a proposal is applied
   * (`createMachineIdentity(...).authorityRevalidator()`). Without its `verifyApiKey` such a proposal is never applied.
   */
  readonly authorityRevalidator?: ExecutionAuthorityRevalidator
  /** Seals stored inputs. Required to hold inputs with credential-like or encrypted-field values. */
  readonly fieldEncryption?: FieldEncryption
  /** Largest stored input, in bytes of canonical JSON (default 65536). */
  readonly maxPayloadBytes?: number
}

export interface ProposeInput { readonly operationKey: string; readonly input: unknown }
export interface DecideInput { readonly approvalId: string; readonly inputDigest: string; readonly reason?: string }
export interface ApprovalIdInput { readonly approvalId: string }
export interface ApplyInput { readonly approvalId: string; readonly inputDigest: string }
export interface ListApprovalsInput {
  readonly status?: ApprovalStatus
  readonly resourceType?: string
  readonly resourceId?: string
  readonly page?: number
  readonly pageSize?: number
}
export interface ApplyOutcome { readonly approval: ApprovalView; readonly result: unknown }

type Definition = OperationDefinition<unknown, unknown> & { readonly approval: OperationApprovalConfig<unknown> }

/** What a mutation of the service decided before writing: the writes, and what its audit record says. */
interface Step {
  readonly record: ApprovalRecord
  readonly writes: readonly ApprovalWrite[]
  readonly view: ApprovalView
  readonly audit: Record<string, unknown>
}
type Stepped<TInput> = TInput & { step?: Step }

/** The request with the proposal's id as its correlation id, so every record of one proposal shares it. */
function correlate(request: RequestContext, approvalId: string, now: Date, signal: AbortSignal = request.signal): RequestContext {
  return freezeRequestContext({ ...request, correlationId: approvalId, authority: { ...request.authority, correlationId: approvalId }, signal }, now)
}

const encoder = new TextEncoder()
/** A sealed payload is larger than its text, and a D1 row holds at most 2 MB. */
const MAX_PAYLOAD_BYTES = 1_000_000
const hash = (text: string): string => sha256Hex(encoder.encode(text))

function requireTenant(request: RequestContext | undefined): { request: RequestContext; tenantId: string } {
  if (request?.scope.kind !== "tenant") throw new ForbiddenError("Approvals are held per tenant. Fix: call the approval service with a tenant request.")
  return { request, tenantId: request.scope.tenantId }
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) throw new ValidationError(`${name} must be a string of 1 to 255 characters.`)
  return value
}

function effectiveStatus(record: ApprovalRecord, nowMs: number): ApprovalStatus {
  return (record.status === "pending" || record.status === "approved") && record.expiresAtMs <= nowMs ? "expired" : record.status
}

function viewOf(record: ApprovalRecord, nowMs: number): ApprovalView {
  return Object.freeze({
    id: record.id, operationKey: record.operationKey, definitionVersion: record.definitionVersion, status: effectiveStatus(record, nowMs), proposerId: record.proposerId,
    target: { resourceType: record.resourceType, resourceId: record.resourceId, version: JSON.parse(record.resourceVersion) as string | number },
    requiredApprovals: record.requiredApprovals, inputDigest: record.inputDigest,
    createdAt: new Date(record.createdAtMs).toISOString(), expiresAt: new Date(record.expiresAtMs).toISOString(),
  })
}

async function findRecord(persistence: ReadOnlyPersistenceProvider, tenantId: string, id: string): Promise<ApprovalRecord> {
  const found = await persistence.repository<ApprovalRecord, string>(APPROVAL_ENTITY).findMany({ filter: Predicate.and(Predicate.eq("tenantId", tenantId), Predicate.eq("id", id)) })
  const record = found.rows[0]
  // The same answer for a proposal that does not exist and for another tenant's.
  if (record === undefined) throw new NotFoundError("Approval not found")
  return record
}

async function findDecisions(persistence: ReadOnlyPersistenceProvider, tenantId: string, approvalId: string): Promise<ApprovalDecisionRecord[]> {
  const found = await persistence.repository<ApprovalDecisionRecord, string>(APPROVAL_DECISION_ENTITY).findMany({
    filter: Predicate.and(Predicate.eq("tenantId", tenantId), Predicate.eq("approvalId", approvalId)),
    sort: [{ field: "decidedAtMs", direction: "asc" }],
  })
  return found.rows
}

const identityOf = (request: RequestContext): ExecutionIdentity => request.identity
const sameIdentity = (a: ExecutionIdentity, b: ExecutionIdentity): boolean => a.actor.id === b.actor.id && a.subject.id === b.subject.id
const overlaps = (a: ExecutionIdentity, b: ExecutionIdentity): boolean => [a.actor.id, a.subject.id].some((id) => id === b.actor.id || id === b.subject.id)

/** The seven methods of the service. */
export type ApprovalMethod = "propose" | "approve" | "reject" | "withdraw" | "apply" | "get" | "list"

/**
 * Whose each member of the environment is while a held operation is applied. A member added to `OperationEnvironment` does
 * not compile until it is listed here, and only the applier's are copied.
 */
const APPLY_ENVIRONMENT = {
  persistence: "applier", runtimeCapabilities: "applier", services: "applier", signal: "applier", deadline: "applier",
  executionBudget: "applier", nestingDepth: "applier", auditSink: "applier", auditSinkFactory: "applier", outboxSinkFactory: "applier",
  auditSanitizer: "applier", maskingKey: "applier", requireMutationPlan: "applier", strictEffectTyping: "applier",
  onCommittedEffectFailure: "applier", traceSpan: "applier", traceParent: "applier", runWithin: "applier",
  request: "proposer", enforceAbac: "proposer", authorizationFactRevalidator: "proposer",
  applyGrant: "service",
} as const satisfies Record<keyof OperationEnvironment, "applier" | "proposer" | "service">

function applierMembers(environment: OperationEnvironment): OperationEnvironment {
  const members = Object.entries(APPLY_ENVIRONMENT).flatMap(([name, owner]) => {
    const value = environment[name as keyof OperationEnvironment]
    return owner === "applier" && value !== undefined ? [[name, value]] : []
  })
  return Object.fromEntries(members) as OperationEnvironment
}

export function createApprovalService(options: ApprovalServiceOptions) {
  const maxBytes = options.maxPayloadBytes ?? DEFAULT_APPROVAL_PAYLOAD_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_PAYLOAD_BYTES) throw new ConfigurationError(`Approval maxPayloadBytes must be a whole number from 1 to ${MAX_PAYLOAD_BYTES}. Fix: set it, or omit it for 65536.`)
  if (typeof options.authorize !== "function" || typeof options.resolveIdentity !== "function") throw new ConfigurationError("The approval service needs authorize and resolveIdentity, because nothing may be decided or applied without them. Fix: pass both.")
  const definitions = new Map<string, Definition>()
  for (const candidate of options.operations) {
    const definition = validateOperationDefinition(candidate as OperationDefinition<unknown, unknown>)
    if (definition.approval === undefined) throw new ConfigurationError(`Operation ${definition.key} is registered for approvals but declares none. Fix: declare approval on it, or leave it out.`)
    if (definitions.has(definition.key)) throw new ConfigurationError(`Operation ${definition.key} is registered twice for approvals. Fix: register each key once.`)
    definitions.set(definition.key, definition as Definition)
  }

  function definitionOf(key: string): Definition {
    const definition = definitions.get(key)
    if (definition === undefined) throw new ValidationError("This operation cannot be proposed: it is not registered with the approval service.")
    return definition
  }

  /** The held operation, at the version the proposal was made under. */
  function sameDefinition(record: ApprovalRecord): Definition {
    const definition = definitions.get(record.operationKey)
    if (definition === undefined || definition.approval.definitionVersion !== record.definitionVersion) {
      throw new ConflictError("The operation of this proposal is unknown or has changed since it was proposed. Fix: reject or withdraw it, and propose again.")
    }
    return definition
  }

  async function parse(definition: Definition, input: unknown): Promise<{ parsed: unknown; canonical: string }> {
    const schema = toValidationSchema(definition.approval.input)
    const parsed = await schema.parseAsync(input)
    let canonical: string
    try { canonical = canonicalJsonString(parsed) } catch (error) {
      throw new ValidationError(`The input of ${definition.key} cannot be held: ${error instanceof Error ? error.message : "not a JSON value"}. Fix: make the approval input schema return JSON values (strings, not Date or bigint).`)
    }
    if (encoder.encode(canonical).length > maxBytes) throw new ValidationError(`The input of ${definition.key} is larger than ${maxBytes} bytes, too large to hold. Fix: propose a smaller change.`)
    // What applying will run is the schema's reading of what was stored, so the two must be the same value.
    if (canonicalJsonString(await schema.parseAsync(JSON.parse(canonical))) !== canonical) throw new ConfigurationError(`The approval input schema of ${definition.key} changes its own output when parsing it again, so the applied input would differ from the approved one. Fix: make the schema idempotent.`)
    return { parsed, canonical }
  }

  function assertStorable(definition: Definition, parsed: unknown): void {
    if (options.fieldEncryption !== undefined) return
    const encrypted = new Set((definition.approval.writes ?? []).flatMap((entity) => [...encryptedFieldsOf(entity).keys()]))
    const holds = (value: unknown): boolean => typeof value === "object" && value !== null && Object.entries(value).some(([key, nested]) => encrypted.has(key) || holds(nested))
    if (hasCredentialKey(parsed) || holds(parsed)) throw new ValidationError(`The input of ${definition.key} holds a credential-like or encrypted field, and the proposal would store it in clear. Fix: give the approval service fieldEncryption, or keep the secret out of the input.`)
  }

  const documentOf = (record: Pick<ApprovalRecord, "id" | "tenantId">) => ({ kind: "approval", tenantId: record.tenantId, id: record.id })

  /** The stored input, checked against the stored digest: a payload changed in the database is refused. */
  async function openPayload(record: ApprovalRecord): Promise<string> {
    let canonical = record.payload
    let digest: string
    if (options.fieldEncryption !== undefined) {
      const session = options.fieldEncryption.session()
      canonical = await session.openDocument(documentOf(record), record.payload)
      digest = await session.fingerprint(record.tenantId, canonical)
    } else digest = hash(canonical)
    if (digest !== record.inputDigest) throw new ConflictError("The stored input of this proposal does not match its digest, so it was changed and is refused.")
    return canonical
  }

  async function decide(action: ApprovalAction, operation: AuthorizationOperationContext, operationKey?: string, approval?: ApprovalView): Promise<AuthorizationDecision> {
    const decision = await options.authorize({ action, operation, ...(operationKey === undefined ? {} : { operationKey }), ...(approval === undefined ? {} : { approval }) })
    const allowed = typeof decision === "boolean" ? decision : decision?.allowed === true
    return { allowed, ...(typeof decision === "object" && decision.reason !== undefined ? { reason: decision.reason } : {}) }
  }

  async function authorizeService(action: ApprovalAction, operation: AuthorizationOperationContext, operationKey?: string, approval?: ApprovalView): Promise<AuthorizationDecision> {
    const { request } = requireTenant(operation.request)
    const decision = await decide(action, operation, operationKey, approval)
    // A read carries no plan.
    if (!decision.allowed || action === "read" || action === "apply") return decision
    return { ...decision, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: APPROVAL_WRITABLE_FIELDS }) }
  }

  async function authorizeOn(action: ApprovalAction, operation: AuthorizationOperationContext, approvalId: unknown): Promise<AuthorizationDecision> {
    const { tenantId } = requireTenant(operation.request)
    const record = await findRecord(operation.persistence, tenantId, text(approvalId, "approvalId"))
    return authorizeService(action, operation, record.operationKey, viewOf(record, operation.services.clock.now().getTime()))
  }

  /** A state-changing service operation: `before` validates and plans, then the same writes go to a transaction or a batch. */
  function mutation<TInput extends object>(name: string, event: string, config: {
    authorize: (operation: AuthorizationOperationContext, input: TInput) => Promise<AuthorizationDecision>
    plan: (operation: PreparationOperationContext, input: TInput) => Promise<Step>
    finish?: (operation: MutationOperationContext | AtomicBatchPreparationContext, step: Step, input: TInput) => Step
    reason?: boolean
  }): OperationRunner<Stepped<TInput>, ApprovalView> {
    const step = (input: Stepped<TInput>): Step => input.step!
    const finished = (operation: MutationOperationContext | AtomicBatchPreparationContext, input: Stepped<TInput>): Step => config.finish?.(operation, step(input), input) ?? step(input)
    const runner = createOperation<Stepped<TInput>, ApprovalView>({
      key: `xonava.approvals.${name}`,
      kind: "mutation",
      idempotency: { mode: "required" },
      atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: ({ operation, input }) => config.authorize(operation, input) },
      audit: {
        action: `approval.${event}`, resourceType: "approval", auditGuarantee: "atomic",
        resolveResourceId: ({ input }) => step(input).record.id,
        extractNewValue: ({ input }) => step(input).audit,
        ...(config.reason ? { resolveReason: ({ input }: { input: Stepped<TInput> }) => (input as { reason?: string }).reason } : {}),
      },
      // Spread last, so a caller cannot supply a plan of its own.
      before: async ({ operation, input }) => ({ ...input, step: await config.plan(operation, input) }),
      execute: async ({ operation, input }) => {
        const planned = finished(operation, input)
        await writeApprovals(operation.persistence, planned.writes)
        return planned.view
      },
      atomicBatch: {
        commands: "semantic",
        prepare: ({ operation, input }) => {
          const planned = finished(operation, input)
          return { commands: approvalCommands(planned.writes), result: planned.view }
        },
      },
    })
    markApprovalServiceDefinition(runner.definition)
    return runner
  }

  const stateOf = (record: ApprovalRecord, view: ApprovalView) => ({ operationKey: record.operationKey, status: view.status, inputDigest: record.inputDigest })

  const propose = mutation<ProposeInput>("propose", "proposed", {
    async authorize(operation, input) {
      const definition = definitionOf(text(input.operationKey, "operationKey"))
      const own = await authorizeService("propose", operation, definition.key)
      if (!own.allowed) return own
      // The proposer must be allowed to run the operation now; applying asks again.
      const { parsed } = await parse(definition, input.input)
      await authorizeOperation({ operation, definition, input: parsed, requireMutationPlan: false })
      return own
    },
    async plan(operation, input) {
      const { request, tenantId } = requireTenant(operation.request)
      const definition = definitionOf(input.operationKey)
      const { parsed, canonical } = await parse(definition, input.input)
      assertStorable(definition, parsed)
      const config = definition.approval
      const target = await config.capture({ input: parsed, operation })
      const fits = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max
      if (!fits(target?.resourceType, 128) || !fits(target.resourceId, 255) || (!Number.isSafeInteger(target.version) && !fits(target.version, 255))) {
        throw new ConfigurationError(`The approval capture of ${definition.key} did not return { resourceType, resourceId, version } that can be stored. Fix: return the target and its version, with a resourceType of at most 128 characters and a resourceId and version of at most 255.`)
      }
      const required = assertRequiredApprovals(typeof config.requiredApprovals === "function" ? config.requiredApprovals({ input: parsed, request }) : config.requiredApprovals, `Operation ${definition.key} approval`)
      const id = operation.services.idGenerator()
      const nowMs = operation.services.clock.now().getTime()
      let payload = canonical
      let inputDigest = hash(canonical)
      if (options.fieldEncryption !== undefined) {
        const session = options.fieldEncryption.session()
        payload = await session.sealDocument(documentOf({ id, tenantId }), canonical)
        inputDigest = await session.fingerprint(tenantId, canonical)
      }
      const record: ApprovalRecord = {
        id, tenantId, operationKey: definition.key, definitionVersion: config.definitionVersion, status: "pending", revision: 1, payload, inputDigest,
        proposerId: request.identity.actor.id, proposerAuthority: "", resourceType: target.resourceType, resourceId: target.resourceId, resourceVersion: JSON.stringify(target.version),
        requiredApprovals: required, createdAtMs: nowMs, expiresAtMs: nowMs + config.expiresInMs, closedAtMs: null,
      }
      const view = viewOf(record, nowMs)
      return { record, view, writes: [], audit: { ...stateOf(record, view), requiredApprovals: required, input: classifyAuditValue(parsed, definition.audit?.fieldClassification) } }
    },
    // The stored authority is the one jobs carry: who asked, under which scope and definition version.
    finish(operation, step) {
      const authority = operation.captureExecutionAuthority({ definitionVersion: step.record.definitionVersion })
      return { ...step, writes: [{ kind: "propose", record: { ...step.record, proposerAuthority: encodeDurableExecutionAuthority(authority) } }] }
    },
  })

  const proposerOf = (record: ApprovalRecord): ExecutionIdentity => {
    const { provenance } = decodeDurableExecutionAuthority(record.proposerAuthority)
    return { actor: provenance.actor, subject: provenance.subject }
  }

  async function load(operation: PreparationOperationContext, approvalId: string) {
    const { request, tenantId } = requireTenant(operation.request)
    const record = await findRecord(operation.persistence, tenantId, approvalId)
    const nowMs = operation.services.clock.now().getTime()
    return { request, tenantId, record, nowMs, status: effectiveStatus(record, nowMs) }
  }

  function assertReviewed(record: ApprovalRecord, digest: unknown): void {
    if (digest !== record.inputDigest) throw new ConflictError("The input digest does not match this proposal. Fix: read the proposal and send the digest of the input you reviewed.")
  }

  function decisionOperation(name: "approve" | "reject") {
    return mutation<DecideInput>(name, name === "approve" ? "approved" : "rejected", {
      reason: true,
      authorize: (operation, input) => authorizeOn(name, operation, input.approvalId),
      async plan(operation, input) {
        const { request, tenantId, record, nowMs, status } = await load(operation, input.approvalId)
        if (status !== "pending" && !(name === "reject" && status === "approved")) throw new ConflictError(`This proposal is ${status}, so it cannot be ${name === "approve" ? "approved" : "rejected"}.`)
        assertReviewed(record, input.inputDigest)
        const canonical = await openPayload(record)
        const identity = identityOf(request)
        const proposer = proposerOf(record)
        if (overlaps(identity, proposer)) throw new ForbiddenError("The proposer of a change cannot decide on it.")
        const decisions = await findDecisions(operation.persistence, tenantId, record.id)
        if (decisions.some((existing) => overlaps(identity, JSON.parse(existing.approver) as StoredApprover))) throw new ConflictError("You have already decided on this proposal.")
        if (name === "approve") {
          const definition = sameDefinition(record)
          const allowed = await definition.approval.separationOfDuties?.({ proposer, approver: identity, input: JSON.parse(canonical) as unknown })
          if (allowed !== undefined && allowed !== true) throw new ForbiddenError("Separation of duties does not allow you to approve this proposal.")
        }
        const approvals = decisions.filter((existing) => existing.decision === "approve").length + (name === "approve" ? 1 : 0)
        const next = name === "reject" ? "rejected" : approvals >= record.requiredApprovals ? "approved" : "pending"
        const reason = resolveAuditReason({ resolveReason: () => input.reason }, input)
        const decision: ApprovalDecisionRecord = {
          id: hash(canonicalJsonString([record.id, identity.actor.id])), tenantId, approvalId: record.id, approverId: identity.actor.id,
          approver: JSON.stringify({ actor: identity.actor, subject: identity.subject }), decision: name, inputDigest: record.inputDigest, reason: reason ?? null, decidedAtMs: nowMs,
        }
        const after = { ...record, status: next, revision: record.revision + 1 } as const
        const view = viewOf(after, nowMs)
        return {
          record, view,
          writes: [{ kind: "transition", read: record, status: next, closedAtMs: next === "rejected" ? nowMs : null, unexpiredAtMs: nowMs }, { kind: "decide", decision }],
          audit: { ...stateOf(record, view), decision: name, approvals },
        }
      },
    })
  }

  const approve = decisionOperation("approve")
  const reject = decisionOperation("reject")

  const withdraw = mutation<ApprovalIdInput>("withdraw", "withdrawn", {
    authorize: (operation, input) => authorizeOn("withdraw", operation, input.approvalId),
    async plan(operation, input) {
      const { request, record, nowMs, status } = await load(operation, input.approvalId)
      if (!sameIdentity(identityOf(request), proposerOf(record))) throw new ForbiddenError("Only the proposer can withdraw a proposal.")
      if (status !== "pending" && status !== "approved") throw new ConflictError(`This proposal is ${status}, so it cannot be withdrawn.`)
      const view = viewOf({ ...record, status: "withdrawn" }, nowMs)
      return { record, view, writes: [{ kind: "transition", read: record, status: "withdrawn", closedAtMs: nowMs }], audit: stateOf(record, view) }
    },
  })

  const get = createOperation<ApprovalIdInput, ApprovalDetail>({
    key: "xonava.approvals.get", kind: "read", exposure: "protected",
    authorization: { authorize: ({ operation, input }) => authorizeOn("read", operation, input.approvalId) },
    async execute({ operation, input }) {
      const { tenantId, record, nowMs } = await load(operation, input.approvalId)
      const decisions = await findDecisions(operation.persistence, tenantId, record.id)
      return {
        ...viewOf(record, nowMs), input: JSON.parse(await openPayload(record)) as unknown,
        decisions: decisions.map((d) => ({ approverId: d.approverId, decision: d.decision, ...(d.reason === null ? {} : { reason: d.reason }), decidedAt: new Date(d.decidedAtMs).toISOString() })),
      }
    },
  })

  const list = createOperation<ListApprovalsInput, { rows: ApprovalView[]; page: number; pageSize: number }>({
    key: "xonava.approvals.list", kind: "read", exposure: "protected",
    authorization: { authorize: async ({ operation }) => authorizeService("read", operation) },
    async execute({ operation, input }) {
      const { tenantId } = requireTenant(operation.request)
      const page = input.page ?? 1
      const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new ValidationError(`page must be at least 1 and pageSize from 1 to ${MAX_PAGE_SIZE}.`)
      const nowMs = operation.services.clock.now().getTime()
      const filters: PredicateNode[] = [Predicate.eq("tenantId", tenantId)]
      const status = input.status
      if (status === "expired") filters.push(Predicate.in("status", ["pending", "approved"]), Predicate.lte("expiresAtMs", nowMs))
      else if (status !== undefined) {
        filters.push(Predicate.eq("status", text(status, "status")))
        if (status === "pending" || status === "approved") filters.push(Predicate.gt("expiresAtMs", nowMs))
      }
      if (input.resourceType !== undefined) filters.push(Predicate.eq("resourceType", text(input.resourceType, "resourceType")))
      if (input.resourceId !== undefined) filters.push(Predicate.eq("resourceId", text(input.resourceId, "resourceId")))
      const found = await operation.persistence.repository<ApprovalRecord, string>(APPROVAL_ENTITY).findMany({
        filter: Predicate.and(...filters), sort: [{ field: "createdAtMs", direction: "desc" }], pagination: { kind: "offset", page, pageSize },
      })
      return { rows: found.rows.map((record) => viewOf(record, nowMs)), page, pageSize }
    },
  })

  /**
   * The rights of a stored identity now, or a refusal. The host's answer must be for that identity and tenant, and must say
   * which attribute policies apply: an unsaid one would leave `operation.enforceAbac?.enforce` unchecked.
   */
  async function currentIdentity(environment: OperationEnvironment, identity: ExecutionIdentity, tenantId: string, operationKey: string, purpose: "proposer" | "approver"): Promise<ResolvedApprovalIdentity> {
    const resolved = await options.resolveIdentity({ identity, tenantId, operationKey, purpose })
    const refused = () => new ForbiddenError(`The ${purpose} of this proposal no longer has the rights it needs.`)
    if (resolved === null || resolved === undefined) throw refused()
    const enforceAbac = resolved.enforceAbac
    if (enforceAbac !== null && typeof enforceAbac?.enforce !== "function") throw new ConfigurationError(`resolveIdentity answered without enforceAbac for the ${purpose}. Fix: return the identity's AbacWriteEnforcer, or enforceAbac: null when the application uses no attribute policies.`)
    if (enforceAbac === null && environment.enforceAbac !== undefined) throw new ConfigurationError(`resolveIdentity answered enforceAbac: null for the ${purpose}, but the caller of apply is held to attribute policies. Fix: return the identity's AbacWriteEnforcer.`)
    const { request } = resolved
    if (request?.scope.kind !== "tenant" || request.scope.tenantId !== tenantId || !sameIdentity(request.identity, identity)) throw refused()
    // A key acts under the restriction it had, never a wider one the host's answer would give the same account, and only while it is live.
    const restriction = principalRestriction(identity.actor)
    const answered = principalRestriction(request.identity.actor)
    if (restriction === undefined && answered === undefined) return resolved
    if (restriction === undefined || answered === undefined || canonicalJsonString(restriction) !== canonicalJsonString(answered)) throw refused()
    const verify = options.authorityRevalidator
    if (verify?.verifyApiKey === undefined) throw new ConfigurationError(`Applying refused: the ${purpose} of this proposal acted with an API key, and the approval service cannot check that the key is still live. Fix: pass authorityRevalidator: createMachineIdentity(...).authorityRevalidator().`)
    const authority = createDurableExecutionAuthority({ from: { request }, causation: { kind: "operation", operationId: "xonava.approvals.apply" }, basis: { kind: "grant" }, definitionVersion: 1, now: environment.services.clock.now() })
    if ((await verify.verifyApiKey({ authority, restriction, signal: request.signal })) !== true) throw refused()
    return resolved
  }

  /** The members of an environment that belong to one identity. Absent means none, never the caller's. */
  const boundTo = (resolved: ResolvedApprovalIdentity) => ({
    request: resolved.request,
    ...(resolved.enforceAbac === null ? {} : { enforceAbac: resolved.enforceAbac }),
    ...(resolved.authorizationFactRevalidator === undefined ? {} : { authorizationFactRevalidator: resolved.authorizationFactRevalidator }),
  })

  interface Ready {
    readonly record: ApprovalRecord
    readonly parsed: unknown
    readonly proposer: ResolvedApprovalIdentity
  }

  /** Everything applying needs to hold, other than what the business transaction itself compares. */
  function readiness(environment: OperationEnvironment, ready: { value?: Ready }) {
    return createOperation<ApplyInput, null>({
      key: "xonava.approvals.apply", kind: "read", exposure: "protected",
      authorization: { authorize: ({ operation, input }) => authorizeOn("apply", operation, input.approvalId) },
      async execute({ operation, input }) {
        const { tenantId, record, status } = await load(operation, input.approvalId)
        if (status !== "approved") throw new ConflictError(`This proposal is ${status}, so it cannot be applied.`)
        assertReviewed(record, input.inputDigest)
        const definition = sameDefinition(record)
        const stored = await openPayload(record)
        const { parsed, canonical } = await parse(definition, JSON.parse(stored))
        if (canonical !== stored) throw new ConflictError("The operation now reads the held input differently. Fix: withdraw the proposal and propose again.")
        const authority = resolveRunAuthority({ stored: decodeDurableExecutionAuthority(record.proposerAuthority), recordScope: operation.request!.scope, runDefinitionVersion: definition.approval.definitionVersion })
        const approvals = (await findDecisions(operation.persistence, tenantId, record.id)).filter((d) => d.decision === "approve" && d.inputDigest === record.inputDigest)
        if (approvals.length < record.requiredApprovals) throw new ConflictError("This proposal does not hold the approvals it requires.")
        const view = viewOf(record, operation.services.clock.now().getTime())
        for (const approval of approvals) {
          const identity = JSON.parse(approval.approver) as StoredApprover
          if (overlaps(identity, authority.identity)) throw new ForbiddenError("The proposer of a change cannot approve it.")
          const resolved = await currentIdentity(environment, identity, tenantId, record.operationKey, "approver")
          const asApprover: AuthorizationOperationContext = { ...operation, ...boundTo(resolved) }
          if (!(await decide("approve", asApprover, record.operationKey, view)).allowed) throw new ForbiddenError("An approver of this proposal may no longer approve it.")
          const allowed = await definition.approval.separationOfDuties?.({ proposer: authority.identity, approver: identity, input: parsed })
          if (allowed !== undefined && allowed !== true) throw new ForbiddenError("Separation of duties no longer allows an approval of this proposal.")
        }
        ready.value = { record, parsed, proposer: await currentIdentity(environment, authority.identity, tenantId, record.operationKey, "proposer") }
        return null
      },
    }).definition
  }

  function guardFor(definition: Definition, parsed: unknown, target: ApprovalTarget): readonly AtomicBatchCheckCommand[] {
    const guard = definition.approval.batchGuard?.({ input: parsed, target }) ?? []
    if (definition.approval.batchGuard !== undefined && (guard.some((command) => command.kind !== "check") || !guard.some((command) => String(command.id) === target.resourceId && command.expectedVersion === target.version))) {
      throw new ConfigurationError(`The approval batchGuard of ${definition.key} does not check the target's id and version. Fix: return checkCommand({ entity, id: target.resourceId, expectedVersion: target.version }).`)
    }
    return guard
  }

  async function applyOnce(environment: OperationEnvironment, input: ApplyInput): Promise<ApplyOutcome> {
    const ready: { value?: Ready } = {}
    // The caller's commit markers (an idempotency receipt) belong to the held change. Run with this check, which changes
    // nothing, they would record the work as committed before it is.
    const { commitMarkers: inherited = [], ...checking } = environment as OperationEnvironment & { readonly commitMarkers?: readonly unknown[] }
    await runComposedOperation({ operation: checking, definition: readiness(environment, ready), input })
    const { record, parsed, proposer } = ready.value!
    const definition = definitionOf(record.operationKey)
    const applier = requireTenant(environment.request).request.identity
    const sinkFactory = environment.auditSinkFactory
    if (sinkFactory === undefined) throw new AuditSinkMissingError("Applying refused: no transactional audit sink is bound, so it could not be recorded with the change. Fix: bind a transactional audit sink factory.")
    const target = viewOf(record, record.createdAtMs).target
    const now = (): number => environment.services.clock.now().getTime()
    const applied = (): Extract<ApprovalWrite, { kind: "transition" }> => ({ kind: "transition", read: record, status: "applied", closedAtMs: now(), unexpiredAtMs: now() })
    const auditRecord = () => ({
      id: environment.services.idGenerator(), occurredAt: new Date(now()), actor: applier.actor, action: "approval.applied", resourceType: "approval", resourceId: record.id,
      tenantId: record.tenantId, oldValue: null, newValue: { operationKey: record.operationKey, status: "applied", inputDigest: record.inputDigest },
      metadata: { approvalId: record.id, correlationId: record.id },
    })
    const grant = issueApplyGrant({
      approvalId: record.id, operationKey: record.operationKey, tenantId: record.tenantId, inputDigest: hash(canonicalJsonString(parsed)),
      guard: guardFor(definition, parsed, target),
      async precondition(operation) {
        const current = await definition.approval.capture({ input: parsed, operation })
        if (current.resourceType !== target.resourceType || current.resourceId !== target.resourceId || current.version !== target.version) {
          throw new ConflictError("The target changed after this change was proposed. Fix: withdraw the proposal and propose against the current version.")
        }
      },
    })
    const held = boundTo(proposer)
    const operation = {
      ...applierMembers(environment),
      // The held operation runs as the proposer, under the proposer's policies; cancellation and deadline stay the applier's.
      ...held,
      request: correlate(held.request, record.id, new Date(now()), environment.request!.signal),
      applyGrant: grant,
      commitMarkers: [...inherited, {
        name: "approval-apply",
        commit: async (_result: unknown, persistence: PersistenceProvider) => {
          await writeApprovals(persistence, [applied()])
          await sinkFactory.create(persistence).write(auditRecord())
        },
        commands: () => [...approvalCommands([applied()]), auditCommand(auditRecord())],
      }],
    }
    const result = await runComposedOperation({ operation, definition, input: parsed })
    return { approval: viewOf({ ...record, status: "applied" }, record.createdAtMs), result }
  }

  /**
   * A concurrent decision makes a compare-and-set miss: the step is read and decided again, so none is lost. An atomic
   * batch reports the miss as `semantic-batch-miss` (`mutation-assertion` on D1); a serializable apply may be rolled back by the database.
   */
  async function contended<T>(environment: OperationEnvironment, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try { return await run() } catch (error) {
        const reason = (error as { details?: { reason?: unknown } }).details?.reason
        const classification = (error as { classification?: unknown }).classification
        const retryable = reason === APPROVAL_CONTENTION || reason === "semantic-batch-miss" || reason === "mutation-assertion" || classification === "serialization" || classification === "deadlock"
        if (!retryable || attempt >= RETRIES || environment.signal?.aborted === true) throw error
      }
    }
  }

  /** How applying appears to an operation manifest. The work itself is `apply`: the held operation commits it. */
  const applying = (): never => { throw new ConfigurationError("Applying runs the held operation, not this definition. Fix: call service.apply.") }
  const applyDescriptor = createOperation<ApplyInput, null>({
    key: "xonava.approvals.apply", kind: "mutation", idempotency: { mode: "required" },
    atomicity: { kind: "standard", mode: "required" },
    authorization: { authorize: ({ operation, input }) => authorizeOn("apply", operation, input.approvalId) },
    audit: { action: "approval.applied", resourceType: "approval", auditGuarantee: "atomic", resolveResourceId: ({ input }) => input.approvalId },
    execute: applying,
    atomicBatch: { commands: "semantic", prepare: applying },
  })

  const run = <TInput, TResult>(environment: OperationEnvironment, definition: OperationDefinition<TInput, TResult>, input: TInput): Promise<TResult> => {
    const request = environment.request
    const approvalId = (input as { approvalId?: unknown }).approvalId
    const correlated = typeof approvalId === "string" && request !== undefined ? { ...environment, request: correlate(request, approvalId, environment.services.clock.now()) } : environment
    return contended(environment, () => runComposedOperation({ operation: correlated, definition, input }))
  }

  const apply = (environment: OperationEnvironment, input: ApplyInput): Promise<ApplyOutcome> => contended(environment, () => applyOnce(environment, input))

  return Object.freeze({
    /** One runner per method, for an operation manifest or a compiled plan. Call the methods below to run them. */
    operations: Object.freeze<Record<ApprovalMethod, AnyOperationRunner>>({ propose, approve, reject, withdraw, apply: Object.freeze({ ...applyDescriptor, run: ({ operation, input }: { operation: OperationEnvironment; input: ApplyInput }) => apply(operation, input) }), get, list }),
    propose: (environment: OperationEnvironment, input: ProposeInput): Promise<ApprovalView> => run(environment, propose.definition, { operationKey: input.operationKey, input: input.input }),
    approve: (environment: OperationEnvironment, input: DecideInput): Promise<ApprovalView> => run(environment, approve.definition, input),
    reject: (environment: OperationEnvironment, input: DecideInput): Promise<ApprovalView> => run(environment, reject.definition, input),
    withdraw: (environment: OperationEnvironment, input: ApprovalIdInput): Promise<ApprovalView> => run(environment, withdraw.definition, input),
    apply,
    get: (environment: OperationEnvironment, input: ApprovalIdInput): Promise<ApprovalDetail> => run(environment, get.definition, input),
    list: (environment: OperationEnvironment, input: ListApprovalsInput = {}): Promise<{ rows: ApprovalView[]; page: number; pageSize: number }> => run(environment, list.definition, input),
  })
}

export type ApprovalService = ReturnType<typeof createApprovalService>
