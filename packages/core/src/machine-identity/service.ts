import { ConfigurationError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "../domain/errors"
import { decodeExecutionScopeId, encodeExecutionScopeId, isAuthorityNarrowing, type ExecutionScope } from "../domain/executionScope"
import { markIssuedApiKeyPrincipal } from "../domain/issuedApiKeyPrincipal"
import { Predicate, type PredicateNode } from "../domain/predicate"
import type { ExecutionIdentity, Principal } from "../domain/principal"
import { API_KEY_AUTHENTICATION_METHOD, principalRestriction, type PrincipalRestriction } from "../domain/principalRestriction"
import type { RequestContext } from "../domain/requestContext"
import { runComposedOperation } from "../operation/operationPipeline"
import type { OperationDefinition } from "../operation/operationDefinition"
import type { OperationEnvironment } from "../operation/operationRunContext"
import { createOperationServices } from "../operation/operationServices"
import { checkCommand, insertCommand, updateCommand, deleteCommand, type AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { SecretProvider, SecretReference } from "../secrets/secrets"
import type { ExecutionAuthorityRevalidator } from "../security/durableExecutionAuthority"
import { sha256Hex } from "../serialization/sha256"
import { canonicalJsonString } from "../serialization/canonicalJson"
import { assertKeyPrefix, generateKey, hashesEqual, hashSecret, newKeyId, parseKey, type ApiKeySecret } from "./credential"
import { assertScopeCatalog, expandScopes, validateScopes, type ScopeCatalog } from "./scopes"
import {
  API_KEY_ENTITY, MACHINE_IDENTITY_CLAIM_ENTITY, SERVICE_ACCOUNT_ENTITY, runCommands,
  type ApiKeyRow, type ClaimRow, type MachineIdentityStore, type ServiceAccountRow,
} from "./store"

const DEFAULT_PAGE = 50
const DEFAULT_LAST_USED_INTERVAL_MS = 60_000

export type MachineIdentityAction =
  | "account.create" | "account.disable" | "account.enable" | "account.list"
  | "key.create" | "key.rotate" | "key.revoke" | "key.list"
  /** Asked for every key issued or rotated: may this requester hand out these scopes? */
  | "scope.grant"

/** The operation key of a management action, as an API key's `operation:` scope names it. */
export const machineIdentityOperationKey = (action: Exclude<MachineIdentityAction, "scope.grant">): string => `xonava.machine-identity.${action}`

export interface MachineIdentityAuthorizationRequest {
  readonly action: MachineIdentityAction
  readonly request: RequestContext
  readonly accountId?: string
  readonly keyId?: string
  readonly scopes?: readonly string[]
}

export interface MachineIdentityConfig {
  readonly store: MachineIdentityStore
  /** Everything an operation needs except persistence and the request: clock, ids, telemetry, audit settings. Default: the system clock, random ids, no telemetry. */
  readonly environment?: Omit<OperationEnvironment, "persistence" | "request" | "requireMutationPlan" | "strictEffectTyping">
  /** The application's decision for every management action. Only `true` admits; there is no default. */
  readonly authorize: (request: MachineIdentityAuthorizationRequest) => boolean | Promise<boolean>
  readonly scopes: ScopeCatalog
  /** Default `sk`. */
  readonly prefix?: string
  /** HMAC key for stored hashes. Changing it invalidates every key. */
  readonly pepper?: { readonly secrets: SecretProvider; readonly reference: SecretReference }
  /** Longest a predecessor may live after a rotation. Default 24 hours, at most 30 days. */
  readonly maxRotationOverlapMs?: number
  /** Longest lifetime a key may be issued with; without it a key may have none. */
  readonly maxKeyTtlMs?: number
  /** `lastUsedAt` is written at most this often per key. Default 60 seconds. */
  readonly lastUsedIntervalMs?: number
  /** Keeps the background `lastUsedAt` write alive where the runtime would cancel it (`ctx.waitUntil`). */
  readonly waitUntil?: (work: Promise<unknown>) => void
}

export interface ServiceAccount {
  readonly id: string
  readonly name: string
  readonly status: "active" | "disabled"
  readonly owner: string
  readonly attributes: Readonly<Record<string, unknown>>
  readonly createdBy: string
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface ApiKeyMetadata {
  readonly keyId: string
  readonly accountId: string
  readonly lastFour: string
  readonly scopes: readonly string[]
  readonly createdBy: string
  readonly createdAt: Date
  readonly expiresAt: Date | null
  readonly revokedAt: Date | null
  readonly revokedBy: string | null
  readonly lastUsedAt: Date | null
  readonly successorKeyId: string | null
}

export type IssuedApiKey =
  | { readonly key: ApiKeyMetadata; readonly secret: ApiKeySecret; readonly secretAlreadyShown: false }
  /** A replay of the same idempotency key: the secret was returned once, by the first answer, and is not stored. */
  | { readonly key: ApiKeyMetadata; readonly secret: null; readonly secretAlreadyShown: true }

export interface Page<T> { readonly items: readonly T[]; readonly nextCursor: string | null }

export interface AuthenticatedApiKey {
  readonly identity: ExecutionIdentity
  readonly scope: ExecutionScope
  readonly account: ServiceAccount
  readonly keyId: string
}

export interface MachineIdentity {
  readonly prefix: string
  createAccount(request: RequestContext, input: { name: string; owner: string; attributes?: Record<string, unknown>; idempotencyKey?: string }): Promise<ServiceAccount>
  setAccountStatus(request: RequestContext, input: { accountId: string; status: "active" | "disabled" }): Promise<ServiceAccount>
  listAccounts(request: RequestContext, input?: { limit?: number; cursor?: string }): Promise<Page<ServiceAccount>>
  createKey(request: RequestContext, input: { accountId: string; scopes: readonly string[]; expiresAt?: Date; idempotencyKey?: string }): Promise<IssuedApiKey>
  /** Creates the successor; the old key expires after `overlapMs` (default 0: at once). */
  rotateKey(request: RequestContext, input: { keyId: string; overlapMs?: number; expiresAt?: Date; idempotencyKey?: string }): Promise<IssuedApiKey>
  /** Immediate. `includeSuccessors` also revokes every key rotated from this one, for a compromised key. */
  revokeKey(request: RequestContext, input: { keyId: string; includeSuccessors?: boolean }): Promise<readonly ApiKeyMetadata[]>
  listKeys(request: RequestContext, input: { accountId: string; limit?: number; cursor?: string }): Promise<Page<ApiKeyMetadata>>
  /** Throws the same `UnauthorizedError` for every way a presented key is not accepted. */
  authenticate(presented: unknown): Promise<AuthenticatedApiKey>
  /** Rechecks a key before its deferred work runs; other revalidation goes to `host`, or is denied without one. */
  authorityRevalidator(host?: ExecutionAuthorityRevalidator): ExecutionAuthorityRevalidator
  /** Retention: deletes up to `limit` keys that expired or were revoked before `now - olderThanMs`. Host maintenance code only. */
  pruneKeys(input: { olderThanMs: number; limit?: number }): Promise<{ deleted: number }>
}

const DEFAULT_ROTATION_OVERLAP_MS = 86_400_000
const MAX_ROTATION_OVERLAP_MS = 30 * DEFAULT_ROTATION_OVERLAP_MS
const MAX_PAGE = 100
const MAX_ROTATION_CHAIN = 100
const MAX_ATTRIBUTE_BYTES = 8192
const UNAUTHENTICATED = "Unauthenticated."

const account = (row: ServiceAccountRow): ServiceAccount => Object.freeze({
  id: row.id, name: row.name, status: row.status, owner: row.owner, attributes: Object.freeze({ ...row.attributes }), createdBy: row.createdBy, createdAt: row.createdAt, updatedAt: row.updatedAt,
})

const metadata = (row: ApiKeyRow): ApiKeyMetadata => Object.freeze({
  keyId: row.id, accountId: row.accountId, lastFour: row.lastFour, scopes: Object.freeze([...row.scopes]), createdBy: row.createdBy, createdAt: row.createdAt,
  expiresAt: row.expiresAt ?? null, revokedAt: row.revokedAt ?? null, revokedBy: row.revokedBy ?? null, lastUsedAt: row.lastUsedAt ?? null, successorKeyId: row.successorKeyId ?? null,
})

const claimId = (...parts: readonly string[]): string => sha256Hex(new TextEncoder().encode(canonicalJsonString(parts)))

function boundedText(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) throw new ValidationError(`${field} must be a non-empty string of at most ${max} characters.`)
  return value
}

function pageLimit(limit: number | undefined): number {
  const value = limit ?? DEFAULT_PAGE
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PAGE) throw new ValidationError(`limit must be an integer from 1 to ${MAX_PAGE}.`)
  return value
}

function scopeIdOf(request: RequestContext): string {
  if (request.scope.kind !== "tenant" && request.scope.kind !== "platform") throw new ForbiddenError("Service accounts belong to a tenant or to the platform. Fix: manage them from a tenant or platform scope.")
  return encodeExecutionScopeId(request.scope)
}

export function createMachineIdentity(config: MachineIdentityConfig): MachineIdentity {
  const prefix = config.prefix ?? "sk"
  assertKeyPrefix(prefix)
  assertScopeCatalog(config.scopes)
  if (typeof config.authorize !== "function") throw new ConfigurationError("createMachineIdentity requires an authorize function: management actions have no default access.")
  const maxOverlap = config.maxRotationOverlapMs ?? DEFAULT_ROTATION_OVERLAP_MS
  const lastUsedInterval = config.lastUsedIntervalMs ?? DEFAULT_LAST_USED_INTERVAL_MS
  if (!Number.isSafeInteger(maxOverlap) || maxOverlap < 0 || maxOverlap > MAX_ROTATION_OVERLAP_MS) throw new ConfigurationError(`maxRotationOverlapMs must be an integer from 0 to ${MAX_ROTATION_OVERLAP_MS}.`)
  if (!Number.isSafeInteger(lastUsedInterval) || lastUsedInterval < 0) throw new ConfigurationError("lastUsedIntervalMs must be a non-negative integer.")
  const { store } = config
  const environment = config.environment ?? { runtimeCapabilities: { deferredExecution: false, cache: false }, services: createOperationServices() }
  const clock = environment.services.clock

  const one = async <T>(entity: Parameters<MachineIdentityStore["find"]>[0], filter: PredicateNode): Promise<T | null> => ((await store.find(entity, filter, 1))[0] ?? null) as T | null
  const keyById = (id: string): Promise<ApiKeyRow | null> => one<ApiKeyRow>(API_KEY_ENTITY as never, Predicate.eq("id", id))
  const accountById = (id: string): Promise<ServiceAccountRow | null> => one<ServiceAccountRow>(SERVICE_ACCOUNT_ENTITY as never, Predicate.eq("id", id))
  const claimById = (id: string): Promise<ClaimRow | null> => one<ClaimRow>(MACHINE_IDENTITY_CLAIM_ENTITY as never, Predicate.eq("id", id))

  /** A row of another scope answers exactly like a row that does not exist. */
  async function ownAccount(scopeId: string, id: unknown): Promise<ServiceAccountRow> {
    const row = await accountById(boundedText(id, "accountId"))
    if (row === null || row.scopeId !== scopeId) throw new NotFoundError("Service account not found.")
    return row
  }
  async function ownKey(scopeId: string, id: unknown): Promise<ApiKeyRow> {
    const row = await keyById(boundedText(id, "keyId"))
    if (row === null || row.scopeId !== scopeId) throw new NotFoundError("API key not found.")
    return row
  }

  async function pepper(): Promise<Uint8Array | undefined> {
    if (config.pepper === undefined) return undefined
    const secret = await config.pepper.secrets.resolve(config.pepper.reference)
    const value = typeof secret.value === "string" ? new TextEncoder().encode(secret.value) : new Uint8Array(secret.value)
    secret.dispose?.()
    if (value.length < 16) throw new ConfigurationError("The API key pepper must be at least 16 bytes. Fix: store a random value of 32 bytes.")
    return value
  }

  async function allow(request: RequestContext, args: Omit<MachineIdentityAuthorizationRequest, "request">): Promise<void> {
    if ((await config.authorize({ ...args, request })) !== true) throw new ForbiddenError(`Not allowed: ${args.action}.`)
  }

  /** A requester that is itself a key can never hand out more than it holds, whatever the application's authorizer says. */
  async function allowGrant(request: RequestContext, accountId: string, scopes: readonly string[]): Promise<void> {
    const granted = expandScopes(config.scopes, scopes)
    for (const principal of [request.identity.actor, request.identity.subject]) {
      const held = principalRestriction(principal)
      if (held !== undefined && (granted.operations.some((key) => !held.operations.includes(key)) || granted.actions.some((action) => !held.actions.includes(action)))) {
        throw new ForbiddenError("An API key cannot issue scopes it does not hold itself.")
      }
    }
    await allow(request, { action: "scope.grant", accountId, scopes })
  }

  type Prepared<T> = { commands: readonly AtomicBatchCommand[]; result: T }

  function run<TInput extends object, T>(request: RequestContext, action: Exclude<MachineIdentityAction, "scope.grant">, input: TInput, options: {
    readonly idempotencyKey: (input: TInput) => string
    readonly target: { readonly accountId?: string; readonly keyId?: string; readonly scopes?: readonly string[] }
    readonly audit: (result: T) => { readonly resourceId: string; readonly value: Record<string, unknown> }
    readonly prepare: () => Promise<Prepared<T>>
  }): Promise<T> {
    const definition: OperationDefinition<TInput, T> = {
      key: machineIdentityOperationKey(action),
      kind: "mutation",
      idempotency: { mode: "derived", key: options.idempotencyKey },
      atomicity: { kind: "atomic-batch" },
      commands: "semantic",
      authorization: { authorize: async () => { await allow(request, { action, ...options.target }); return { allowed: true } } },
      audit: {
        action: `machineIdentity.${action}`, resourceType: action.startsWith("account.") ? "service-account" : "api-key", auditGuarantee: "atomic",
        resolveResourceId: ({ result }) => options.audit(result).resourceId,
        extractNewValue: ({ result }) => options.audit(result).value,
      },
      prepare: () => options.prepare(),
    }
    return runComposedOperation({ operation: { ...environment, persistence: store.provider, request, requireMutationPlan: false, strictEffectTyping: true }, definition, input })
  }

  function read<T>(request: RequestContext, action: "account.list" | "key.list", execute: () => Promise<T>, accountId?: string): Promise<T> {
    const definition: OperationDefinition<object, T> = {
      key: machineIdentityOperationKey(action),
      kind: "read",
      exposure: "protected",
      authorization: { authorize: async () => { await allow(request, { action, ...(accountId === undefined ? {} : { accountId }) }); return { allowed: true } } },
      execute: () => execute(),
    }
    return runComposedOperation({ operation: { ...environment, persistence: store.provider, request, requireMutationPlan: true, strictEffectTyping: true }, definition, input: {} })
  }

  /** A batch lost to a concurrent claim is run again once, and then reports what the winner did. */
  async function retryingClaim<T>(work: () => Promise<T>): Promise<T> {
    try { return await work() } catch (error) {
      if (!(error instanceof ConflictError)) throw error
      return work()
    }
  }

  async function replayOf(id: string, fingerprint: string): Promise<ClaimRow | null> {
    const claim = await claimById(id)
    if (claim !== null && claim.fingerprint !== fingerprint) throw new ConflictError("This idempotency key or name was already used for a different request.")
    return claim
  }
  const stillClaimed = (claim: ClaimRow): AtomicBatchCommand => checkCommand({ entity: MACHINE_IDENTITY_CLAIM_ENTITY, id: claim.id })
  const claimInsert = (id: string, fingerprint: string, targetId: string): AtomicBatchCommand => insertCommand({ entity: MACHINE_IDENTITY_CLAIM_ENTITY, values: { id, fingerprint, targetId } })
  const accountActive = (accountId: string): AtomicBatchCommand => checkCommand({ entity: SERVICE_ACCOUNT_ENTITY, id: accountId, condition: Predicate.eq("status", "active") })

  function assertExpiry(expiresAt: Date | undefined, now: Date): Date | null {
    if (expiresAt === undefined) return config.maxKeyTtlMs === undefined ? null : new Date(now.getTime() + config.maxKeyTtlMs)
    if (!(expiresAt instanceof Date) || !(expiresAt.getTime() > now.getTime())) throw new ValidationError("expiresAt must be a date in the future.")
    if (config.maxKeyTtlMs !== undefined && expiresAt.getTime() - now.getTime() > config.maxKeyTtlMs) throw new ValidationError(`expiresAt may be at most ${config.maxKeyTtlMs} ms from now.`)
    return expiresAt
  }

  async function issueRow(args: { scopeId: string; accountId: string; scopes: readonly string[]; expiresAt: Date | null; createdBy: string; now: Date }) {
    const id = newKeyId()
    const generated = generateKey(prefix, id)
    const row: ApiKeyRow = {
      id, scopeId: args.scopeId, accountId: args.accountId, secretHash: hashSecret(generated.secret, await pepper()), lastFour: generated.lastFour,
      scopes: [...args.scopes], createdBy: args.createdBy, createdAt: args.now, expiresAt: args.expiresAt, revokedAt: null, revokedBy: null,
      lastUsedAt: null, successorKeyId: null, revision: 1,
    }
    return { row, secret: generated.key, insert: insertCommand({ entity: API_KEY_ENTITY, values: { ...row } }) }
  }

  async function replayedKey(claim: ClaimRow): Promise<Prepared<IssuedApiKey>> {
    const row = await keyById(claim.targetId)
    if (row === null) throw new NotFoundError("API key not found.")
    return { commands: [stillClaimed(claim)], result: { key: metadata(row), secret: null, secretAlreadyShown: true } }
  }

  const keyAudit = (result: IssuedApiKey) => ({ resourceId: result.key.keyId, value: { accountId: result.key.accountId, scopes: [...result.key.scopes], lastFour: result.key.lastFour, expiresAt: result.key.expiresAt?.toISOString() ?? null, replayed: result.secretAlreadyShown } })

  function touch(row: ApiKeyRow, now: Date): void {
    if (row.lastUsedAt !== null && row.lastUsedAt !== undefined && now.getTime() - row.lastUsedAt.getTime() < lastUsedInterval) return
    // Best effort, never awaited: conditional on the revision so it can never overwrite a revoke or a rotation, and it does
    // not move the revision, so it never makes one of them fail.
    const work = runCommands(store, [updateCommand({ entity: API_KEY_ENTITY, id: row.id, values: { lastUsedAt: now }, condition: Predicate.eq("revision", row.revision) })]).catch(() => undefined)
    config.waitUntil?.(work)
  }

  const self: MachineIdentity = {
    prefix,

    async createAccount(request, input) {
      const scopeId = scopeIdOf(request)
      const name = boundedText(input.name, "name")
      const owner = boundedText(input.owner, "owner")
      const attributes = input.attributes ?? {}
      const encoded = canonicalJsonString(attributes)
      if (typeof attributes !== "object" || Array.isArray(attributes) || encoded.length > MAX_ATTRIBUTE_BYTES) throw new ValidationError(`attributes must be an object of at most ${MAX_ATTRIBUTE_BYTES} bytes.`)
      const fingerprint = claimId(name, owner, encoded)
      const claimKey = input.idempotencyKey === undefined
        ? claimId("account-name", scopeId, name)
        : claimId("account-request", scopeId, boundedText(input.idempotencyKey, "idempotencyKey", 255))
      return retryingClaim(() => run<object, ServiceAccount>(request, "account.create", { name }, {
        idempotencyKey: () => claimKey,
        target: {},
        audit: (result) => ({ resourceId: result.id, value: { name: result.name, owner: result.owner } }),
        prepare: async () => {
          if (input.idempotencyKey !== undefined) {
            const claim = await replayOf(claimKey, fingerprint)
            if (claim !== null) return { commands: [stillClaimed(claim)], result: account(await ownAccount(scopeId, claim.targetId)) }
          }
          const nameClaim = claimId("account-name", scopeId, name)
          if (await claimById(nameClaim)) throw new ValidationError("A service account with this name already exists.")
          const now = clock.now()
          const row: ServiceAccountRow = { id: `sa_${newKeyId()}`, scopeId, name, status: "active", owner, attributes: JSON.parse(encoded) as Record<string, unknown>, createdBy: request.identity.actor.id, createdAt: now, updatedAt: now, revision: 1 }
          return {
            commands: [
              claimInsert(nameClaim, fingerprint, row.id),
              ...(claimKey === nameClaim ? [] : [claimInsert(claimKey, fingerprint, row.id)]),
              insertCommand({ entity: SERVICE_ACCOUNT_ENTITY, values: { ...row } }),
            ],
            result: account(row),
          }
        },
      }))
    },

    async setAccountStatus(request, input) {
      const scopeId = scopeIdOf(request)
      if (input.status !== "active" && input.status !== "disabled") throw new ValidationError("status must be active or disabled.")
      const action = input.status === "active" ? "account.enable" : "account.disable"
      return run<object, ServiceAccount>(request, action, { accountId: input.accountId }, {
        idempotencyKey: () => `${input.accountId}:${input.status}`,
        target: { accountId: input.accountId },
        audit: (result) => ({ resourceId: result.id, value: { status: result.status } }),
        prepare: async () => {
          const row = await ownAccount(scopeId, input.accountId)
          const next = { status: input.status, updatedAt: clock.now(), revision: row.revision + 1 }
          return { commands: [updateCommand({ entity: SERVICE_ACCOUNT_ENTITY, id: row.id, values: next, condition: Predicate.eq("revision", row.revision) })], result: account({ ...row, ...next }) }
        },
      })
    },

    async listAccounts(request, input = {}) {
      const scopeId = scopeIdOf(request)
      const limit = pageLimit(input.limit)
      return read(request, "account.list", async () => {
        const filter = input.cursor === undefined ? Predicate.eq("scopeId", scopeId) : Predicate.and(Predicate.eq("scopeId", scopeId), Predicate.gt("id", boundedText(input.cursor, "cursor")))
        const rows = await store.find(SERVICE_ACCOUNT_ENTITY, filter, limit + 1)
        const items = rows.slice(0, limit).map(account)
        return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null }
      })
    },

    async createKey(request, input) {
      const scopeId = scopeIdOf(request)
      const scopes = validateScopes(config.scopes, input.scopes)
      const idempotencyKey = input.idempotencyKey === undefined ? newKeyId() : boundedText(input.idempotencyKey, "idempotencyKey", 255)
      const claimKey = claimId("key-create", scopeId, idempotencyKey)
      const fingerprint = claimId(input.accountId, canonicalJsonString(scopes), input.expiresAt?.toISOString() ?? "")
      return retryingClaim(() => run<object, IssuedApiKey>(request, "key.create", { accountId: input.accountId }, {
        idempotencyKey: () => claimKey,
        target: { accountId: input.accountId, scopes },
        audit: keyAudit,
        prepare: async () => {
          await allowGrant(request, input.accountId, scopes)
          const owner = await ownAccount(scopeId, input.accountId)
          const claim = await replayOf(claimKey, fingerprint)
          if (claim !== null) return replayedKey(claim)
          if (owner.status !== "active") throw new ValidationError("The service account is disabled.")
          const now = clock.now()
          const issued = await issueRow({ scopeId, accountId: owner.id, scopes, expiresAt: assertExpiry(input.expiresAt, now), createdBy: request.identity.actor.id, now })
          return { commands: [accountActive(owner.id), claimInsert(claimKey, fingerprint, issued.row.id), issued.insert], result: { key: metadata(issued.row), secret: issued.secret, secretAlreadyShown: false } }
        },
      }))
    },

    async rotateKey(request, input) {
      const scopeId = scopeIdOf(request)
      const overlap = input.overlapMs ?? 0
      if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap > maxOverlap) throw new ValidationError(`overlapMs must be an integer from 0 to ${maxOverlap}.`)
      const idempotencyKey = input.idempotencyKey === undefined ? newKeyId() : boundedText(input.idempotencyKey, "idempotencyKey", 255)
      const claimKey = claimId("key-rotate", scopeId, idempotencyKey)
      const fingerprint = claimId(input.keyId, String(overlap), input.expiresAt?.toISOString() ?? "")
      return retryingClaim(() => run<object, IssuedApiKey>(request, "key.rotate", { keyId: input.keyId }, {
        idempotencyKey: () => claimKey,
        target: { keyId: input.keyId },
        audit: keyAudit,
        prepare: async () => {
          const old = await ownKey(scopeId, input.keyId)
          await allowGrant(request, old.accountId, old.scopes)
          const claim = await replayOf(claimKey, fingerprint)
          if (claim !== null) return replayedKey(claim)
          const now = clock.now()
          // Already rotated comes first: the loser of two rotations finds the key already expiring, and must hear why.
          if (old.successorKeyId !== null) throw new ConflictError("This key was already rotated.")
          if (!usable(old, now)) throw new ValidationError("A revoked or expired key cannot be rotated.")
          const owner = await ownAccount(scopeId, old.accountId)
          if (owner.status !== "active") throw new ValidationError("The service account is disabled.")
          const lifetime = old.expiresAt === null ? undefined : new Date(now.getTime() + (old.expiresAt.getTime() - old.createdAt.getTime()))
          const issued = await issueRow({ scopeId, accountId: old.accountId, scopes: old.scopes, expiresAt: assertExpiry(input.expiresAt ?? lifetime, now), createdBy: request.identity.actor.id, now })
          const retiresAt = new Date(Math.min(now.getTime() + overlap, old.expiresAt?.getTime() ?? Number.MAX_SAFE_INTEGER))
          return {
            commands: [
              accountActive(owner.id),
              updateCommand({ entity: API_KEY_ENTITY, id: old.id, values: { expiresAt: retiresAt, successorKeyId: issued.row.id, revision: old.revision + 1 }, condition: Predicate.eq("revision", old.revision) }),
              claimInsert(claimKey, fingerprint, issued.row.id),
              issued.insert,
            ],
            result: { key: metadata(issued.row), secret: issued.secret, secretAlreadyShown: false },
          }
        },
      }))
    },

    async revokeKey(request, input) {
      const scopeId = scopeIdOf(request)
      // A rotation that commits between the read and the batch moves the revision; the retry then sees its successor.
      return retryingClaim(() => run<object, readonly ApiKeyMetadata[]>(request, "key.revoke", { keyId: input.keyId }, {
        idempotencyKey: () => `${input.keyId}:revoke`,
        target: { keyId: input.keyId },
        audit: (result) => ({ resourceId: input.keyId, value: { revoked: result.map((key) => key.keyId) } }),
        prepare: async () => {
          const chain = [await ownKey(scopeId, input.keyId)]
          while (input.includeSuccessors === true && chain.length < MAX_ROTATION_CHAIN) {
            const next = chain[chain.length - 1]!.successorKeyId
            const row = next === null ? null : await keyById(next)
            if (row === null) break
            chain.push(row)
          }
          const now = clock.now()
          const commands = chain.map((row) => row.revokedAt !== null
            ? checkCommand({ entity: API_KEY_ENTITY, id: row.id })
            : updateCommand({ entity: API_KEY_ENTITY, id: row.id, values: { revokedAt: now, revokedBy: request.identity.actor.id, revision: row.revision + 1 }, condition: Predicate.eq("revision", row.revision) }))
          return { commands, result: chain.map((row) => metadata(row.revokedAt !== null ? row : { ...row, revokedAt: now, revokedBy: request.identity.actor.id })) }
        },
      }))
    },

    async listKeys(request, input) {
      const scopeId = scopeIdOf(request)
      const limit = pageLimit(input.limit)
      return read(request, "key.list", async () => {
        const owner = await ownAccount(scopeId, input.accountId)
        const mine = [Predicate.eq("scopeId", scopeId), Predicate.eq("accountId", owner.id), ...(input.cursor === undefined ? [] : [Predicate.gt("id", boundedText(input.cursor, "cursor"))])]
        const rows = await store.find(API_KEY_ENTITY, Predicate.and(...mine), limit + 1)
        const items = rows.slice(0, limit).map(metadata)
        return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.keyId : null }
      }, input.accountId)
    },

    async authenticate(presented) {
      const parsed = parseKey(prefix, presented)
      if (parsed === null) throw new UnauthorizedError(UNAUTHENTICATED)
      const row = await keyById(parsed.keyId)
      const key = await pepper()
      // The same hashing and comparison whether or not the key id exists.
      const matches = hashesEqual(hashSecret(parsed.secret, key), row?.secretHash ?? "0".repeat(64))
      const now = clock.now()
      if (row === null || !matches || !usable(row, now)) throw new UnauthorizedError(UNAUTHENTICATED)
      const owner = await accountById(row.accountId)
      if (owner === null || owner.status !== "active" || owner.scopeId !== row.scopeId) throw new UnauthorizedError(UNAUTHENTICATED)
      const granted = expandScopes(config.scopes, row.scopes)
      const restriction: PrincipalRestriction = Object.freeze({ keyId: row.id, operations: Object.freeze([...granted.operations]), actions: Object.freeze([...granted.actions]) })
      const principal: Principal = Object.freeze({
        id: owner.id,
        kind: "service",
        authentication: Object.freeze({ kind: "authenticated", method: API_KEY_AUTHENTICATION_METHOD, authenticatedAt: now.toISOString(), sessionId: row.id, restriction }),
      })
      markIssuedApiKeyPrincipal(principal)
      touch(row, now)
      return Object.freeze({ identity: Object.freeze({ actor: principal, subject: principal }), scope: decodeExecutionScopeId(row.scopeId), account: account(owner), keyId: row.id })
    },

    authorityRevalidator(host) {
      return {
        revalidate: async (args) => host ? host.revalidate(args) : false,
        verifyApiKey: async ({ authority, restriction }) => {
          if (host?.verifyApiKey !== undefined && (await host.verifyApiKey({ authority, restriction })) !== true) return false
          const row = await keyById(restriction.keyId)
          if (row === null || !usable(row, clock.now())) return false
          const owner = await accountById(row.accountId)
          if (owner === null || owner.status !== "active" || owner.scopeId !== row.scopeId) return false
          const { actor, subject, target } = authority.provenance
          if (actor.id !== owner.id || subject.id !== owner.id || target.scopeId !== row.scopeId || !isAuthorityNarrowing(decodeExecutionScopeId(row.scopeId), authority.scope)) return false
          const granted = expandScopes(config.scopes, row.scopes)
          return restriction.operations.every((key) => granted.operations.includes(key)) && restriction.actions.every((action) => granted.actions.includes(action))
        },
      }
    },

    async pruneKeys(input) {
      if (!Number.isSafeInteger(input.olderThanMs) || input.olderThanMs < 0) throw new ValidationError("olderThanMs must be a non-negative integer.")
      const cutoff = new Date(clock.now().getTime() - input.olderThanMs)
      const rows = await store.find(API_KEY_ENTITY, Predicate.or(Predicate.lte("expiresAt", cutoff), Predicate.lte("revokedAt", cutoff)), pageLimit(input.limit))
      let deleted = 0
      for (const row of rows) {
        const claims = await store.find(MACHINE_IDENTITY_CLAIM_ENTITY, Predicate.eq("targetId", row.id), MAX_PAGE)
        try {
          await runCommands(store, [deleteCommand({ entity: API_KEY_ENTITY, id: row.id }), ...claims.map((claim) => deleteCommand({ entity: MACHINE_IDENTITY_CLAIM_ENTITY, id: claim.id }))])
          deleted++
        } catch (error) {
          // Another pruner removed it first.
          if (!(error instanceof ConflictError)) throw error
        }
      }
      return { deleted }
    },
  }
  return Object.freeze(self)
}

/** A key is usable until, and not at, the instant it expires. */
function usable(row: ApiKeyRow, now: Date): boolean {
  return row.revokedAt === null && (row.expiresAt === null || now.getTime() < row.expiresAt.getTime())
}
