import { createAbacAuthorizer, type AbacAuthorizer } from "../domain/abacAuthorizer"
import { assertAbacPoliciesMatchCatalog, createAbacBundleCache } from "../domain/abacBundleFactory"
import { defineAbacModule, type AbacModuleCatalog } from "../domain/abacCatalog"
import { explainAbacDecision, type AbacExplanation, type ExplainAbacDecisionArgs } from "../domain/abacExplain"
import { policyScopeProblem, scopeMatchesContext } from "../domain/abacPolicyScope"
import type { AbacContext, AbacPolicy, VerifiedAbacPolicyBundle } from "../domain/abacTypes"
import { ConfigurationError, InvalidPolicyConfigurationError } from "../domain/errors"
import { projectResponseRecord } from "../domain/fieldAccess"
import type { PredicateNode } from "../domain/predicate"
import type { FieldDescriptor, FieldFormat } from "../persistence/provider"

/** The caller, as plain values. Take them from your verified session, never from the request body. */
export interface AccessSubject {
  readonly userId: string
  readonly roleId?: string | null
  readonly branchId?: string | null
  readonly departmentId?: string | null
  readonly tenantId?: string | null
}

export interface AccessControlOptions {
  /** The module's actions, capabilities and fields. A policy that names anything else is refused. */
  readonly catalog: AbacModuleCatalog
  /**
   * The policies of one tenant, for all of its roles and users; each subject gets those that apply to it. A list is checked at
   * once. A function is asked for every subject, so use it when policies live in a database or differ per tenant.
   */
  readonly policies: readonly AbacPolicy[] | ((subject: AccessSubject) => Promise<readonly AbacPolicy[]> | readonly AbacPolicy[])
  /** `tenant` (the default) for the users of a customer, `platform` for your own operators. */
  readonly mode?: "tenant" | "platform"
  /** The fields an answer may contain, and how each is masked. Default: the fields of the catalog. Others are left out. */
  readonly fields?: Readonly<Record<string, { readonly format?: FieldFormat }>>
  /** Prepared policy sets kept in memory, one per different subject. Default 64. */
  readonly maxEntries?: number
}

export interface AccessWrite {
  readonly action: string
  /** The row as it will be stored. For a delete, the stored row. */
  readonly record: Record<string, unknown>
  /** The row as it is stored now, or `null` when the write creates it. Both must permit the write. */
  readonly existing: Record<string, unknown> | null
  /** The fields the write changes. Default: every field of `record`. */
  readonly changedFields?: readonly string[]
}

/** What one subject may do. It is a snapshot: make a new one for each request, so changed policies take effect. */
export interface SubjectAccess {
  /** May the subject do this on at least some records? Use it for a menu or before a list, never for one record. */
  can(action: string): boolean
  canRecord(action: string, record: Record<string, unknown>): boolean
  /** The condition a row must meet. Add it to your query. Throws `ForbiddenError` when the subject may not do this at all. */
  scope(action: string): PredicateNode
  /** Throws `ForbiddenError` when the write, or one of the changed fields, is not permitted. */
  assertWrite(write: AccessWrite): void
  /** The part of a stored row the subject may see. Throws `ForbiddenError` when the subject may not read the row. */
  visible<T extends Record<string, unknown>>(record: T): Partial<T>
  /** Why a decision is what it is. For operators and tests, not for the caller. */
  explain(question: Omit<ExplainAbacDecisionArgs, "bundle">): AbacExplanation
  /** The full set of checks, capabilities included. */
  readonly authorizer: AbacAuthorizer
  readonly bundle: VerifiedAbacPolicyBundle
}

export interface AccessControl {
  forSubject(subject: AccessSubject): Promise<SubjectAccess>
}

const OPTION_KEYS = ["catalog", "policies", "mode", "fields", "maxEntries"]
const SUBJECT_KEYS = ["userId", "roleId", "branchId", "departmentId", "tenantId"]
const FORMATS = Object.keys({ text: 1, email: 1, phone: 1, date: 1, identifier: 1, json: 1 } satisfies Record<FieldFormat, 1>)

/**
 * Attribute-based permissions without the rest of the framework. It selects the policies that apply to a subject and hands them
 * to the same evaluator the framework uses; it decides nothing itself.
 */
export function createAccessControl(options: AccessControlOptions): AccessControl {
  assertKeys(options, OPTION_KEYS, "createAccessControl", "setting")
  const mode = options.mode ?? "tenant"
  if (mode !== "tenant" && mode !== "platform") throw new ConfigurationError(`createAccessControl has the mode "${String(mode)}". Fix: use "tenant" or "platform".`)
  const catalog = defineAbacModule(structuredClone(options.catalog))
  const { moduleKey } = catalog
  const fields = answerFields(options.fields ?? Object.fromEntries(Object.keys(catalog.fields).map((name) => [name, {}])))
  const bundles = createAbacBundleCache(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries })

  let load: (subject: AccessSubject) => Promise<readonly AbacPolicy[]> | readonly AbacPolicy[]
  if (typeof options.policies === "function") load = options.policies
  else {
    // A private copy: the list that was checked is the list that decides.
    const policies = structuredClone([...options.policies])
    assertScopes(moduleKey, mode, policies)
    assertAbacPoliciesMatchCatalog({ moduleKey, catalog, policies })
    load = () => policies
  }

  return Object.freeze({
    async forSubject(subject: AccessSubject) {
      const context = subjectContext(subject)
      const bundle = await bundles.create({
        mode,
        moduleKey,
        context,
        catalog,
        provider: {
          async resolve() {
            const policies = await load(subject)
            // Checked before the selection: a policy that can match nobody, such as a deny without its role, must not vanish.
            assertScopes(moduleKey, mode, policies)
            return policies.filter((policy) => scopeMatchesContext(policy.source, { mode, context }))
          },
        },
      })
      return subjectAccess(bundle, fields)
    },
  })
}

function subjectAccess(bundle: VerifiedAbacPolicyBundle, fields: Record<string, FieldDescriptor>): SubjectAccess {
  const authorizer = createAbacAuthorizer(bundle)
  return Object.freeze({
    can: (action: string) => authorizer.authorizeCollection(action).allowed,
    canRecord(action: string, record: Record<string, unknown>) {
      assertRecord(record, "canRecord")
      return authorizer.canRecordAction(action, record)
    },
    scope: (action: string) => authorizer.assertCollectionAction(action).scope,
    assertWrite({ action, record, existing, changedFields }: AccessWrite) {
      assertRecord(record, "assertWrite")
      if (existing !== null && !isRow(existing)) throw new ConfigurationError("assertWrite was called without an existing row. Fix: pass the stored row, or null when the write creates it.")
      authorizer.assertWrite({ action, record, ...(existing !== null ? { existing } : {}), ...(changedFields !== undefined ? { changedFields: [...changedFields] } : {}) })
    },
    visible<T extends Record<string, unknown>>(record: T): Partial<T> {
      assertRecord(record, "visible")
      authorizer.assertRecordAction("read", record)
      return projectResponseRecord({ entity: { fields }, record, overrides: authorizer.fieldReadPlan(record) })
    },
    explain: (question: Omit<ExplainAbacDecisionArgs, "bundle">) => explainAbacDecision({ ...question, bundle }),
    authorizer,
    bundle,
  })
}

function assertKeys(value: object, known: readonly string[], owner: string, what: string): void {
  for (const key of Object.keys(value)) if (!known.includes(key)) throw new ConfigurationError(`${owner} has the unknown ${what} "${key}". Fix: use only ${known.join(", ")}.`)
}

/** An unknown or empty value would silently drop the policies of that role or branch, denies included. */
function subjectContext(subject: AccessSubject): AbacContext {
  assertKeys(subject, SUBJECT_KEYS, "The access subject", "value")
  const context: AbacContext = {}
  for (const key of SUBJECT_KEYS) {
    const value: unknown = subject[key as keyof AccessSubject]
    if (value == null && key !== "userId") continue
    if (typeof value !== "string" || value === "") throw new ConfigurationError(`The access subject has no usable ${key}. Fix: pass a non-empty string${key === "userId" ? "" : ", or leave it out"}.`)
    context[key] = value
  }
  return context
}

function assertScopes(moduleKey: string, mode: "tenant" | "platform", policies: readonly AbacPolicy[]): void {
  for (const { source } of policies) {
    const problem = policyScopeProblem(source, mode)
    if (problem !== undefined) throw new InvalidPolicyConfigurationError(`Policy "${source.policyId}" can never apply: ${problem}. Fix: correct its source.`, { moduleKey, policyId: source.policyId, issues: [{ code: "POLICY_SCOPE_INVALID", message: problem }] })
  }
}

function assertRecord(record: unknown, method: string): void {
  if (!isRow(record)) throw new ConfigurationError(`${method} was called without a record. Fix: pass the stored row; when it was not found, answer that first.`)
}

function isRow(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function answerFields(declared: Readonly<Record<string, { readonly format?: FieldFormat }>>): Record<string, FieldDescriptor> {
  return Object.fromEntries(Object.entries(declared).map(([name, { format }]): [string, FieldDescriptor] => {
    if (format !== undefined && !FORMATS.includes(format)) throw new ConfigurationError(`Field "${name}" has the unknown format "${String(format)}". Fix: use only ${FORMATS.join(", ")}.`)
    // Only the format is read, to mask a value; the type plays no part in an answer.
    return [name, { type: "custom", ...(format !== undefined ? { format } : {}) }]
  }))
}
