import { ConfigurationError } from "../../domain/errors"
import { resolveNumberSetting } from "../../domain/settings"
import type { SecretProvider, SecretReference } from "../../secrets/secrets"
import { canonicalJsonString } from "../../serialization/canonicalJson"
import { hmacSha256Hex } from "../../serialization/hmac"
import { AUDIT_ERASED_TEXT, type AuditRecord } from "./audit"

const DEFAULT_KEY_CACHE_MS = 300_000
const DEFAULT_PAGE_SIZE = 500
const DEFAULT_REWRITE_PAGE_SIZE = 100
const DEFAULT_SEAL_BATCH_SIZE = 50
const DEFAULT_SEAL_LIMIT = 10_000
const DEFAULT_CONFLICT_RETRIES = 5

/**
 * Tamper-evident audit records (0.10). What this proves, what it does not, and the design are in docs/spec/audit-chain.md.
 *
 * Every protected record carries a keyed seal (HMAC-SHA-256) written in the business transaction. A chainer links committed
 * records asynchronously, per scope, into a keyed hash chain (`chainSeq`, `chainPrev`, `chainMac`). A verifier recomputes both.
 * Keys come through the secrets contract and never enter the database, a log, an error or an export.
 */

export const AUDIT_CHAIN_VERSION = 1
/** The previous-link value of the first link of a scope. */
export const AUDIT_CHAIN_GENESIS = "genesis"
/** The scope under which the activation record is stored in the marker table and anchored. It cannot collide with a chain scope (`g`, `t:<tenant>`). */
export const AUDIT_ACTIVATION_SCOPE = "@activation"
/** Fields whose content may be erased without breaking the chain; each is covered by a salted keyed digest, not by its content. */
export const AUDIT_ERASABLE_FIELDS = ["actorId", "resourceId", "oldValue", "newValue", "metadata", "reason"] as const
export type AuditErasableField = (typeof AUDIT_ERASABLE_FIELDS)[number]

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/
const MIN_KEY_BYTES = 32
const HEX64 = /^[0-9a-f]{64}$/
const MAX_UNSEALED_FINDINGS = 100
const textEncoder = new TextEncoder()

// ---------------------------------------------------------------------------------------------------------------- keys

export interface AuditKeyringConfig {
  /** The key new records are sealed with. It must be a key of `keys`. */
  readonly activeKeyId: string
  /**
   * Key id → reference. Rotate by adding a key and moving `activeKeyId` to it; keep old ids for as long as records sealed with them
   * exist (verification and pruned-marker checks need them). Ids are written next to each record; they are not secret.
   */
  readonly keys: Readonly<Record<string, SecretReference>>
}

export interface AuditKeyring {
  readonly activeKeyId: string
  /** The ids this keyring can resolve. */
  readonly keyIds: readonly string[]
  /** The key bytes of `keyId`, or `undefined` when the id is not configured. Provider failures reject. */
  key(keyId: string, signal?: AbortSignal): Promise<Uint8Array | undefined>
}

export interface AuditKeyringOptions {
  /** How long a resolved key is reused when the provider gives no expiry. Defaults to 300 000 ms. */
  readonly cacheMs?: number
  readonly now?: () => number
}

/** Key material never appears in the keyring's string form, JSON form or inspection output. */
export function createAuditKeyring(provider: SecretProvider, config: AuditKeyringConfig, options: AuditKeyringOptions = {}): AuditKeyring {
  if (!provider || typeof provider.resolve !== "function") throw new ConfigurationError("An audit keyring needs a secret provider. Fix: pass the SecretProvider that holds the audit keys.")
  if (!config || typeof config !== "object" || config.keys === null || typeof config.keys !== "object") throw new ConfigurationError("An audit keyring needs { activeKeyId, keys }. Fix: declare the key ids and their secret references.")
  const ids = Object.keys(config.keys)
  if (ids.length === 0) throw new ConfigurationError("An audit keyring needs at least one key. Fix: add a key id and a secret reference to keys.")
  for (const id of ids) if (!KEY_ID.test(id)) throw new ConfigurationError(`Audit key id "${id}" is not allowed. Fix: use 1 to 64 letters, digits, dot, dash or underscore.`)
  if (!Object.hasOwn(config.keys, config.activeKeyId)) throw new ConfigurationError("The active audit key id is not one of the configured keys. Fix: set activeKeyId to a key of keys.")
  const cacheMs = options.cacheMs ?? DEFAULT_KEY_CACHE_MS
  if (!Number.isSafeInteger(cacheMs) || cacheMs < 0) throw new ConfigurationError("Audit keyring cacheMs must be a non-negative integer.")
  const now = options.now ?? Date.now
  const references = new Map(ids.map((id) => [id, config.keys[id]!]))
  const cache = new Map<string, { bytes: Uint8Array; until: number }>()
  const inflight = new Map<string, Promise<Uint8Array>>()

  const load = async (keyId: string, signal?: AbortSignal): Promise<Uint8Array> => {
    const hit = cache.get(keyId)
    if (hit && hit.until > now()) return hit.bytes
    if (hit) { cache.delete(keyId); hit.bytes.fill(0) }
    const resolved = await provider.resolve(references.get(keyId)!, signal ? { signal } : undefined)
    const raw = typeof resolved.value === "string" ? textEncoder.encode(resolved.value) : Uint8Array.from(resolved.value)
    resolved.dispose?.()
    if (raw.length < MIN_KEY_BYTES) throw new ConfigurationError(`Audit key "${keyId}" is shorter than ${MIN_KEY_BYTES} bytes. Fix: store a random key of at least ${MIN_KEY_BYTES} bytes.`)
    const expires = resolved.expiresAt?.getTime()
    if (expires !== undefined && expires <= now()) throw new ConfigurationError(`Audit key "${keyId}" resolved already expired. Fix: rotate the secret in the provider.`)
    const until = Math.min(now() + cacheMs, expires ?? Number.POSITIVE_INFINITY)
    cache.set(keyId, { bytes: raw, until })
    return raw
  }
  const keyring: AuditKeyring = {
    activeKeyId: config.activeKeyId,
    keyIds: Object.freeze([...ids]),
    async key(keyId, signal) {
      if (!references.has(keyId)) return undefined
      const pending = inflight.get(keyId) ?? load(keyId, signal).finally(() => inflight.delete(keyId))
      inflight.set(keyId, pending)
      return pending
    },
  }
  // The closure holds the key bytes; nothing on the object itself can print them.
  Object.defineProperty(keyring, "toJSON", { value: () => ({ activeKeyId: config.activeKeyId, keyIds: ids }), enumerable: false })
  return Object.freeze(keyring)
}

// ------------------------------------------------------------------------------------------------------------ formulas

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json }
const mac = (key: Uint8Array, label: string, parts: readonly unknown[]): string => hmacSha256Hex(key, textEncoder.encode(canonicalJsonString([`xonava.audit.${label}.v${AUDIT_CHAIN_VERSION}`, ...parts])))

/** The scope a record chains in: one chain per tenant, plus one for records without a tenant. */
export function auditChainScope(tenantId: string | null): string { return tenantId === null ? "g" : `t:${tenantId}` }

/** The value as the database stores and returns it: JSON in, JSON out. */
function stored(value: unknown): Json { return value === undefined || value === null ? null : (JSON.parse(JSON.stringify(value)) as Json) }

/** The facts of one record as they come back from the database. */
export interface AuditChainRow {
  readonly id: string
  readonly createdAtMs: number
  readonly tenantId: string | null
  readonly action: string
  readonly resourceType: string
  readonly resourceId: string
  readonly actorId: string
  readonly actorType: string
  readonly oldValue: unknown
  readonly newValue: unknown
  readonly metadata: unknown
  /** Absent on a record written without a reason; such a record seals exactly as before reasons existed. */
  readonly reason?: string | null
  readonly seal: string | null
  readonly sealKid: string | null
  /** Field name → `{ d, s }`: the salted keyed digest and the field's own random salt. Erasing a field drops its `s`, which no one can guess back. */
  readonly fieldDigests: Readonly<Record<string, AuditFieldDigest>> | null
  /** JSON text `{ fields, at, kid, mac }` once personal fields were erased. */
  readonly erased: string | null
  readonly chainScope: string | null
  readonly chainSeq: number | null
  readonly chainPrev: string | null
  readonly chainMac: string | null
  readonly chainKid: string | null
}

export interface AuditFieldDigest { readonly d: string; readonly s?: string }

export interface AuditSeal {
  readonly seal: string
  readonly sealKid: string
  readonly fieldDigests: Readonly<Record<Exclude<AuditErasableField, "reason">, AuditFieldDigest> & { reason?: AuditFieldDigest }>
  readonly chainScope: string
}

type SealFacts = Pick<AuditChainRow, "id" | "createdAtMs" | "tenantId" | "action" | "resourceType" | "actorType">

function fieldValue(row: Pick<AuditChainRow, AuditErasableField>, field: AuditErasableField): Json { return stored(row[field]) }
export function auditFieldDigest(key: Uint8Array, keyId: string, saltHex: string, field: AuditErasableField, value: unknown): string { return mac(key, "field", [keyId, saltHex, field, stored(value)]) }
export function computeAuditSeal(key: Uint8Array, keyId: string, facts: SealFacts, digests: Readonly<Record<string, AuditFieldDigest>>): string {
  return mac(key, "seal", [keyId, facts.id, facts.createdAtMs, auditChainScope(facts.tenantId), facts.tenantId, facts.action, facts.resourceType, facts.actorType, ...AUDIT_ERASABLE_FIELDS.flatMap((field) => (field === "reason" && digests.reason === undefined ? [] : [digests[field]?.d ?? null]))])
}
export function computeAuditLink(key: Uint8Array, keyId: string, link: { scope: string; seq: number; id: string; seal: string; prev: string }): string {
  return mac(key, "link", [keyId, link.scope, link.seq, link.id, link.seal, link.prev])
}
export function computePruneMarkerMac(key: Uint8Array, keyId: string, marker: { scope: string; throughSeq: number; throughMac: string; at: number }): string {
  return mac(key, "prune", [keyId, marker.scope, marker.throughSeq, marker.throughMac, marker.at])
}
export function computeCheckpointMac(key: Uint8Array, keyId: string, checkpoint: { scope: string; seq: number; mac: string; at: number }): string {
  return mac(key, "checkpoint", [keyId, checkpoint.scope, checkpoint.seq, checkpoint.mac, checkpoint.at])
}
function computeErasureMac(key: Uint8Array, keyId: string, erasure: { id: string; fields: readonly string[]; at: number }): string {
  return mac(key, "erase", [keyId, erasure.id, [...erasure.fields].sort(), erasure.at])
}

// ----------------------------------------------------------------------------------------------------------------- seal

export interface AuditSealer {
  /** Seals a record that already sits in the table (activation adopts the records written before protection). Same seal as `seal`, computed from the stored row. */
  sealRow(row: AuditChainRow): Promise<AuditSeal>
  /** Seals one record. Pure apart from key resolution and the random salt; it never reads the database, so it adds no contention. */
  seal(record: AuditRecord): Promise<AuditSeal>
}

export function createAuditSealer(keyring: AuditKeyring, options: { readonly randomBytes?: (length: number) => Uint8Array } = {}): AuditSealer {
  const random = options.randomBytes ?? ((length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length)))
  const sealValues = async (facts: SealFacts, row: Record<AuditErasableField, unknown>): Promise<AuditSeal> => {
    const keyId = keyring.activeKeyId
    const key = await keyring.key(keyId)
    if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
    const salt = () => Array.from(random(16), (byte) => byte.toString(16).padStart(2, "0")).join("")
    const fields = AUDIT_ERASABLE_FIELDS.filter((field) => field !== "reason" || (row.reason ?? null) !== null)
    const fieldDigests = Object.fromEntries(fields.map((field) => { const s = salt(); return [field, Object.freeze({ d: auditFieldDigest(key, keyId, s, field, row[field]), s })] })) as unknown as AuditSeal["fieldDigests"]
    return Object.freeze({ seal: computeAuditSeal(key, keyId, facts, fieldDigests), sealKid: keyId, fieldDigests: Object.freeze(fieldDigests), chainScope: auditChainScope(facts.tenantId) })
  }
  return Object.freeze({
    async seal(record: AuditRecord): Promise<AuditSeal> {
      const row = { actorId: record.actor.id, resourceId: record.resourceId, oldValue: record.oldValue, newValue: record.newValue, metadata: record.metadata ?? null, reason: record.reason ?? null }
      return sealValues({ id: record.id, createdAtMs: record.occurredAt.getTime(), tenantId: record.tenantId, action: record.action, resourceType: record.resourceType, actorType: record.actor.kind }, row)
    },
    async sealRow(row: AuditChainRow): Promise<AuditSeal> { return sealValues(row, row as unknown as Record<AuditErasableField, unknown>) },
  })
}

/**
 * The erasure receipt a 0.11 erase writes into `erased` when it blanks personal fields. Only a holder of the key can make one, so
 * erasing by raw SQL without it is reported as tampering.
 */
export async function sealAuditErasure(keyring: AuditKeyring, args: { id: string; fields: readonly AuditErasableField[]; at: number }): Promise<string> {
  const keyId = keyring.activeKeyId
  const key = await keyring.key(keyId)
  if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  const fields = [...new Set(args.fields)].sort()
  return JSON.stringify({ fields, at: args.at, kid: keyId, mac: computeErasureMac(key, keyId, { id: args.id, fields, at: args.at }) })
}

// --------------------------------------------------------------------------------------------------------- verification

export type AuditFindingKind =
  | "record-edited" // the content or structure of a record no longer matches its seal
  | "link-invalid" // a link's chain fields do not match its keyed hash: the link was edited, forged, re-numbered or reordered
  | "chain-gap" // sequence numbers are missing: linked records were deleted
  | "chain-break" // a link does not continue from the link before it: a record was replaced or removed
  | "seal-stripped" // a linked record has no seal
  | "forged-pending" // an unlinked sealed record fails its seal
  | "erasure-invalid" // personal fields were blanked without a valid erasure receipt
  | "marker-invalid" // a prune marker fails its keyed hash
  | "tail-truncated" // an anchor is ahead of the table: the newest records were deleted
  | "anchor-mismatch" // an anchor disagrees with the link at its sequence number
  | "anchor-invalid" // an anchor fails its keyed hash
  | "unsealed-record" // activation exists and a record without a seal is in the table: it was inserted after activation
  | "activation-invalid" // the activation record fails its keyed hash
  | "activation-removed" // an anchor published after activation shows the activation record was removed or replaced
  | "unknown-key" // a record names a key id this keyring does not have; it could not be checked

export interface AuditFinding {
  readonly kind: AuditFindingKind
  readonly scope: string
  readonly recordId?: string
  readonly seq?: number
  readonly fromSeq?: number
  readonly toSeq?: number
  readonly fields?: readonly string[]
  readonly detail: string
}

export interface AuditCheckpoint {
  readonly scope: string
  readonly seq: number
  readonly mac: string
  readonly at: number
  readonly kid: string
  /** Keyed hash of the other fields; an anchor store the attacker can write cannot forge it. */
  readonly sig: string
}

export interface AuditPruneMarker {
  readonly scope: string
  readonly throughSeq: number
  readonly throughMac: string
  readonly at: number
  readonly kid: string
  readonly mac: string
}

export interface AuditChainReader {
  /** Every scope that has linked records or prune markers. */
  scopes(): Promise<readonly string[]>
  /** Linked records of `scope` with `chainSeq` greater than `afterSeq`, ascending, at most `limit`. */
  linked(scope: string, afterSeq: number, limit: number): Promise<readonly AuditChainRow[]>
  /** Sealed records not yet linked, over every scope, ascending by id after `afterId`, at most `limit`. */
  pending(afterId: string | null, limit: number): Promise<readonly AuditChainRow[]>
  markers(scope: string): Promise<readonly AuditPruneMarker[]>
  /** Records without a seal and without a link: written before protection was enabled, or by a sink that was not configured. */
  unprotected(): Promise<{ readonly count: number; readonly newestAtMs: number | null }>
  /** The signed activation record, when protection was activated. */
  activation(): Promise<AuditPruneMarker | undefined>
  /** Records without a seal and without a link, ascending by id after `afterId`, at most `limit`. */
  unsealed(afterId: string | null, limit: number): Promise<readonly AuditChainRow[]>
}

export interface AuditScopeReport {
  readonly scope: string
  readonly linked: number
  readonly headSeq: number
  readonly headMac: string | null
  readonly prunedThroughSeq: number
}

export interface AuditVerification {
  /** `tampered`: a finding other than `unknown-key`. `unverifiable`: only `unknown-key` findings. `verified`: no findings. */
  readonly status: "verified" | "tampered" | "unverifiable"
  readonly findings: readonly AuditFinding[]
  readonly scopes: readonly AuditScopeReport[]
  /** Not covered by any chain. Reported, never a finding. */
  readonly unprotected: number
  /** Sealed but not linked yet: a deleted record here is not detected (see the spec's unprotected window). */
  readonly pending: { readonly count: number; readonly oldestAtMs: number | null }
  /** Records whose personal fields were erased with a valid receipt. */
  readonly erased: number
  /** Whether anchors were supplied: without one, deleting the newest records is not detected. */
  readonly anchored: boolean
  /** Whether an activation record exists. When false, protection was never activated (or its record was removed, which only an anchor exposes) and unsealed records are only counted. */
  readonly activated: boolean
  /** Unsealed records found after activation; each is a finding (the first 100 are listed). */
  readonly unsealed: number
}

export interface AuditVerifyOptions {
  readonly anchors?: readonly AuditCheckpoint[]
  readonly pageSize?: number
  readonly signal?: AbortSignal
}

const TOMBSTONES = new Set<unknown>([null, AUDIT_ERASED_TEXT])

type ParsedErasure = { readonly fields: readonly string[]; readonly valid: boolean }

async function parseErasure(row: AuditChainRow, keyring: AuditKeyring): Promise<ParsedErasure | null> {
  if (row.erased === null) return null
  try {
    const parsed = JSON.parse(row.erased) as { fields?: unknown; at?: unknown; kid?: unknown; mac?: unknown }
    if (!Array.isArray(parsed.fields) || typeof parsed.at !== "number" || typeof parsed.kid !== "string" || typeof parsed.mac !== "string") return { fields: [], valid: false }
    const fields = parsed.fields.filter((field): field is string => typeof field === "string" && (AUDIT_ERASABLE_FIELDS as readonly string[]).includes(field))
    const key = await keyring.key(parsed.kid)
    const valid = key !== undefined && fields.length === parsed.fields.length && parsed.mac === computeErasureMac(key, parsed.kid, { id: row.id, fields, at: parsed.at }) && fields.every((field) => TOMBSTONES.has(row[field as AuditErasableField]))
    return { fields, valid }
  } catch { return { fields: [], valid: false } }
}

/** Checks one record against its seal. Returns the findings (without scope-level context) and whether the record was erased. */
async function checkRecord(row: AuditChainRow, keyring: AuditKeyring, scope: string, pending: boolean): Promise<{ findings: AuditFinding[]; erased: boolean; checked: boolean }> {
  const findings: AuditFinding[] = []
  const kind: AuditFindingKind = pending ? "forged-pending" : "record-edited"
  const at = { scope, recordId: row.id, ...(row.chainSeq === null ? {} : { seq: row.chainSeq }) }
  if (row.seal === null || row.sealKid === null || row.fieldDigests === null) {
    findings.push({ kind: "seal-stripped", ...at, detail: `Record ${row.id} is ${pending ? "unlinked" : "linked"} but has no complete seal.` })
    return { findings, erased: false, checked: false }
  }
  const key = await keyring.key(row.sealKid)
  if (!key) {
    findings.push({ kind: "unknown-key", ...at, detail: `Record ${row.id} is sealed with key "${row.sealKid}", which this keyring does not have.` })
    return { findings, erased: false, checked: false }
  }
  const erasure = await parseErasure(row, keyring)
  if (erasure && !erasure.valid) findings.push({ kind: "erasure-invalid", ...at, detail: `Record ${row.id} has blanked personal fields without a valid erasure receipt.` })
  const erasedFields = new Set(erasure?.valid ? erasure.fields : [])
  const edited: string[] = []
  for (const field of AUDIT_ERASABLE_FIELDS) {
    if (erasedFields.has(field)) continue
    const digest = row.fieldDigests[field]
    // A reason-less record has no reason digest; a reason that appears on one has none either and is reported.
    if (field === "reason" && digest === undefined && (row.reason ?? null) === null) continue
    if (digest?.s === undefined || digest.d !== auditFieldDigest(key, row.sealKid, digest.s, field, fieldValue(row, field))) edited.push(field)
  }
  if (row.seal !== computeAuditSeal(key, row.sealKid, row, row.fieldDigests)) edited.push("structure")
  if (row.chainScope !== null && row.chainScope !== auditChainScope(row.tenantId)) edited.push("scope")
  if (edited.length > 0) findings.push({ kind, ...at, fields: edited, detail: `Record ${row.id} no longer matches its seal in: ${edited.join(", ")}.` })
  return { findings, erased: erasedFields.size > 0, checked: true }
}

export async function verifyAuditPruneMarker(marker: AuditPruneMarker, keyring: AuditKeyring): Promise<boolean> {
  const key = await keyring.key(marker.kid)
  return key !== undefined && marker.mac === computePruneMarkerMac(key, marker.kid, marker)
}

export async function verifyAuditCheckpoint(keyring: AuditKeyring, checkpoint: AuditCheckpoint): Promise<boolean> {
  const key = await keyring.key(checkpoint.kid)
  return key !== undefined && checkpoint.sig === computeCheckpointMac(key, checkpoint.kid, checkpoint)
}

/**
 * Walks every chain of the reader and reports what no longer holds. Read-only. A prune marker (valid keyed hash) lets the chain start
 * after the pruned prefix; a missing prefix without one is a deletion. Anchors supply what the table cannot: the newest link, as
 * published somewhere the table's writers cannot edit.
 */
export async function verifyAuditChain(reader: AuditChainReader, keyring: AuditKeyring, options: AuditVerifyOptions = {}): Promise<AuditVerification> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new ConfigurationError("Audit verify pageSize must be a positive integer.")
  const findings: AuditFinding[] = []
  const reports: AuditScopeReport[] = []
  let erased = 0
  const anchorsByScope = new Map<string, AuditCheckpoint>()
  const activationAnchors: AuditCheckpoint[] = []
  for (const anchor of options.anchors ?? []) {
    if (anchor.scope === AUDIT_ACTIVATION_SCOPE) { if (await verifyAuditCheckpoint(keyring, anchor)) activationAnchors.push(anchor); else findings.push({ kind: "anchor-invalid", scope: anchor.scope, seq: anchor.seq, detail: "The activation anchor fails its keyed hash; the anchor store may have been altered." }); continue }
    if (!(await verifyAuditCheckpoint(keyring, anchor))) { findings.push({ kind: "anchor-invalid", scope: anchor.scope, seq: anchor.seq, detail: `The anchor for scope ${anchor.scope} at sequence ${anchor.seq} fails its keyed hash; the anchor store may have been altered.` }); continue }
    const best = anchorsByScope.get(anchor.scope)
    if (!best || anchor.seq > best.seq) anchorsByScope.set(anchor.scope, anchor)
  }
  const scopes = new Set([...(await reader.scopes()), ...anchorsByScope.keys()])
  for (const scope of [...scopes].sort()) {
    options.signal?.throwIfAborted()
    let floorSeq = 0
    let floorMac = AUDIT_CHAIN_GENESIS
    for (const marker of await reader.markers(scope)) {
      if (!(await verifyAuditPruneMarker(marker, keyring))) { findings.push({ kind: "marker-invalid", scope, seq: marker.throughSeq, detail: `The prune marker through sequence ${marker.throughSeq} of scope ${scope} fails its keyed hash.` }); continue }
      if (marker.throughSeq > floorSeq) { floorSeq = marker.throughSeq; floorMac = marker.throughMac }
    }
    let expected = floorSeq + 1
    let prev = floorMac
    let after = floorSeq
    let linked = 0
    let headSeq = floorSeq
    let headMac: string | null = floorSeq === 0 ? null : floorMac
    const macAtAnchor = new Map<number, string>()
    const anchor = anchorsByScope.get(scope)
    for (;;) {
      options.signal?.throwIfAborted()
      const page = await reader.linked(scope, after, pageSize)
      if (page.length === 0) break
      for (const row of page) {
        const seq = row.chainSeq!
        after = seq
        linked += 1
        const record = await checkRecord(row, keyring, scope, false)
        findings.push(...record.findings)
        if (record.erased) erased += 1
        if (seq > expected) findings.push({ kind: "chain-gap", scope, fromSeq: expected, toSeq: seq - 1, detail: `Sequence ${expected} to ${seq - 1} of scope ${scope} is missing: linked records were deleted before record ${row.id}.` })
        const key = row.chainKid === null ? undefined : await keyring.key(row.chainKid)
        if (row.chainMac === null || row.chainPrev === null || row.seal === null) {
          if (row.seal !== null) findings.push({ kind: "link-invalid", scope, seq, recordId: row.id, detail: `Link ${seq} of scope ${scope} has incomplete chain fields.` })
        } else if (!key) {
          findings.push({ kind: "unknown-key", scope, seq, recordId: row.id, detail: `Link ${seq} of scope ${scope} names key "${row.chainKid}", which this keyring does not have.` })
        } else {
          if (row.chainMac !== computeAuditLink(key, row.chainKid!, { scope, seq, id: row.id, seal: row.seal, prev: row.chainPrev })) findings.push({ kind: "link-invalid", scope, seq, recordId: row.id, detail: `Link ${seq} of scope ${scope} (record ${row.id}) does not match its keyed hash: it was edited, forged, re-numbered or reordered.` })
          else if (seq === expected && row.chainPrev !== prev) findings.push({ kind: "chain-break", scope, seq, recordId: row.id, detail: `Link ${seq} of scope ${scope} (record ${row.id}) does not continue from the link before it: that record was replaced or altered.` })
        }
        if (anchor && seq === anchor.seq && row.chainMac !== null) macAtAnchor.set(seq, row.chainMac)
        prev = row.chainMac ?? prev
        expected = seq + 1
        headSeq = seq
        headMac = row.chainMac
      }
    }
    if (anchor) {
      if (anchor.seq > headSeq) findings.push({ kind: "tail-truncated", scope, fromSeq: headSeq + 1, toSeq: anchor.seq, detail: `The anchor reaches sequence ${anchor.seq} of scope ${scope} but the table ends at ${headSeq}: the newest ${anchor.seq - headSeq} link(s) were deleted.` })
      else if (anchor.seq > floorSeq && macAtAnchor.get(anchor.seq) !== anchor.mac) findings.push({ kind: "anchor-mismatch", scope, seq: anchor.seq, detail: `The link at sequence ${anchor.seq} of scope ${scope} differs from the anchor published for it.` })
    }
    reports.push({ scope, linked, headSeq, headMac, prunedThroughSeq: floorSeq })
  }
  const activation = await reader.activation()
  if (activation && !(await verifyAuditPruneMarker(activation, keyring))) findings.push({ kind: "activation-invalid", scope: AUDIT_ACTIVATION_SCOPE, detail: "The activation record fails its keyed hash." })
  for (const anchor of activationAnchors) {
    if (!activation || activation.mac !== anchor.mac) findings.push({ kind: "activation-removed", scope: AUDIT_ACTIVATION_SCOPE, detail: activation ? "The activation record differs from the one an anchor published." : "An anchor published after activation shows the activation record was removed." })
  }
  let unsealed = 0
  if (activation) {
    for (let afterUnsealed: string | null = null; ;) {
      options.signal?.throwIfAborted()
      const rows: readonly AuditChainRow[] = await reader.unsealed(afterUnsealed, pageSize)
      for (const row of rows) {
        unsealed += 1
        if (unsealed <= MAX_UNSEALED_FINDINGS) findings.push({ kind: "unsealed-record", scope: row.chainScope ?? auditChainScope(row.tenantId), recordId: row.id, detail: `Record ${row.id} has no seal but protection was activated: it was inserted after activation, whatever its timestamp says.` })
      }
      if (rows.length < pageSize) break
      afterUnsealed = rows[rows.length - 1]!.id
    }
  }
  let pendingCount = 0
  let oldest: number | null = null
  let afterId: string | null = null
  for (;;) {
    options.signal?.throwIfAborted()
    const rows = await reader.pending(afterId, pageSize)
    for (const row of rows) {
      pendingCount += 1
      oldest = oldest === null ? row.createdAtMs : Math.min(oldest, row.createdAtMs)
      const record = await checkRecord(row, keyring, row.chainScope ?? auditChainScope(row.tenantId), true)
      findings.push(...record.findings)
      if (record.erased) erased += 1
    }
    if (rows.length < pageSize) break
    afterId = rows[rows.length - 1]!.id
  }
  const unprotected = activation ? { count: 0 } : await reader.unprotected()
  const tampered = findings.some((finding) => finding.kind !== "unknown-key")
  return Object.freeze({ status: tampered ? "tampered" : findings.length > 0 ? "unverifiable" : "verified", findings: Object.freeze(findings), scopes: Object.freeze(reports), unprotected: unprotected.count, pending: Object.freeze({ count: pendingCount, oldestAtMs: oldest }), erased, anchored: anchorsByScope.size > 0 || activationAnchors.length > 0, activated: activation !== undefined, unsealed } as AuditVerification)
}

// -------------------------------------------------------------------------------------------------------------- chainer

export interface AuditChainLink { readonly id: string; readonly seq: number; readonly prev: string; readonly mac: string; readonly kid: string }

export interface AuditChainWriter {
  /** Scopes that have at least one sealed, unlinked record. */
  pendingScopes(limit: number): Promise<readonly string[]>
  /** The newest link of the scope, or the newest prune marker when no linked record remains. */
  head(scope: string): Promise<{ readonly seq: number; readonly mac: string; readonly row?: AuditChainRow; readonly marker?: AuditPruneMarker } | undefined>
  /** Sealed, unlinked records of the scope, oldest first. */
  pendingOf(scope: string, limit: number): Promise<readonly AuditChainRow[]>
  /**
   * Writes the links in one atomic step. Resolves `"conflict"` when another chainer took the sequence numbers first (the unique
   * (scope, seq) constraint); nothing is written then.
   */
  append(scope: string, links: readonly AuditChainLink[]): Promise<"ok" | "conflict">
  /**
   * Runs one chain step while nothing else links `scope`: a writer bound to a transaction that holds the scope's head lock, which
   * writers that link in their own transaction (`audit.link: "transaction"`) also take. Omitted: no such writer exists.
   */
  exclusive?<T>(scope: string, step: (locked: AuditChainWriter) => Promise<T>): Promise<T>
}

/** The newest link of a chain, as `AuditChainWriter.head` returns it. */
export type AuditChainHead = NonNullable<Awaited<ReturnType<AuditChainWriter["head"]>>>

/** Refuses to extend a chain whose newest link or prune marker no longer verifies. */
export async function assertAuditChainHead(keyring: AuditKeyring, scope: string, head: AuditChainHead | undefined): Promise<void> {
  if (head?.row) {
    const check = await checkRecord(head.row, keyring, scope, false)
    const headKey = head.row.chainKid === null ? undefined : await keyring.key(head.row.chainKid)
    const intact = check.findings.length === 0 && headKey !== undefined && head.row.seal !== null && head.row.chainPrev !== null && head.row.chainMac === computeAuditLink(headKey, head.row.chainKid!, { scope, seq: head.seq, id: head.row.id, seal: head.row.seal, prev: head.row.chainPrev })
    if (!intact) throw new ConfigurationError(`Audit chain of scope ${scope} is not extended: its newest link (sequence ${head.seq}) fails verification. Fix: run the verify command and investigate before chaining again.`)
  }
  if (head?.marker && !(await verifyAuditPruneMarker(head.marker, keyring))) throw new ConfigurationError(`Audit chain of scope ${scope} is not extended: its prune marker fails verification. Fix: run the verify command and investigate before chaining again.`)
}

/**
 * The links that put `rows` after `after`, in the order given. A record that fails its own seal is left out: the chain must not vouch
 * for it, and the verifier reports it as forged. The chainer and the in-transaction writers both link through this.
 */
export async function buildAuditChainLinks(keyring: AuditKeyring, scope: string, after: { readonly seq: number; readonly mac: string } | undefined, rows: readonly AuditChainRow[]): Promise<readonly AuditChainLink[]> {
  const sound: { id: string; seal: string }[] = []
  for (const row of rows) {
    if (row.seal === null) continue
    if ((await checkRecord(row, keyring, scope, true)).findings.length === 0) sound.push({ id: row.id, seal: row.seal })
  }
  return linkAuditSeals(keyring, scope, after, sound)
}

/**
 * The link formula over seals, in the order given, continuing after `after`. For records sealed by this process and not stored yet (a
 * D1 batch inserts them already linked); stored records go through {@link buildAuditChainLinks}, which checks each seal first.
 */
export async function linkAuditSeals(keyring: AuditKeyring, scope: string, after: { readonly seq: number; readonly mac: string } | undefined, seals: readonly { readonly id: string; readonly seal: string }[]): Promise<readonly AuditChainLink[]> {
  const keyId = keyring.activeKeyId
  const key = await keyring.key(keyId)
  if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  let prev = after?.mac ?? AUDIT_CHAIN_GENESIS
  let seq = after?.seq ?? 0
  return seals.map(({ id, seal }) => {
    seq += 1
    const link = computeAuditLink(key, keyId, { scope, seq, id, seal, prev })
    const entry = { id, seq, prev, mac: link, kid: keyId }
    prev = link
    return entry
  })
}

export interface AuditChainerOptions {
  /** Records linked per atomic step. Defaults to 50 (a D1 batch holds few statements). */
  readonly batchSize?: number
  /** Stops after this many linked records in one run. Defaults to 10 000. */
  readonly limit?: number
  /** Retries after losing a race to another chainer. Defaults to 5. */
  readonly conflictRetries?: number
  readonly signal?: AbortSignal
}

export interface AuditChainResult { readonly linked: number; readonly scopes: number; readonly conflicts: number }

/**
 * Links committed, sealed records into their scope's chain, oldest first. Safe to run from several processes: the unique sequence
 * number makes one of two overlapping runs lose and retry. Extending a chain whose newest link fails its keyed hash is refused.
 */
export async function chainAuditRecords(writer: AuditChainWriter, keyring: AuditKeyring, options: AuditChainerOptions = {}): Promise<AuditChainResult> {
  const batchSize = options.batchSize ?? DEFAULT_SEAL_BATCH_SIZE
  const limit = options.limit ?? DEFAULT_SEAL_LIMIT
  const retries = resolveNumberSetting("Audit chainer conflictRetries", { default: DEFAULT_CONFLICT_RETRIES, min: 0, max: 100 }, options.conflictRetries)
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new ConfigurationError("Audit chainer batchSize must be an integer from 1 to 1000.")
  if (!Number.isSafeInteger(limit) || limit < 1) throw new ConfigurationError("Audit chainer limit must be a positive integer.")
  if (!(await keyring.key(keyring.activeKeyId))) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  let linked = 0
  let conflicts = 0
  const scopes = await writer.pendingScopes(1000)
  for (const scope of scopes) {
    let failures = 0
    while (linked < limit) {
      options.signal?.throwIfAborted()
      const size = Math.min(batchSize, limit - linked)
      const step = async (target: AuditChainWriter): Promise<number | "conflict"> => {
        const head = await target.head(scope)
        await assertAuditChainHead(keyring, scope, head)
        const rows = await target.pendingOf(scope, size)
        const links = rows.length === 0 ? [] : await buildAuditChainLinks(keyring, scope, head, rows)
        if (links.length === 0) return 0
        return (await target.append(scope, links)) === "conflict" ? "conflict" : links.length
      }
      const done = writer.exclusive ? await writer.exclusive(scope, step) : await step(writer)
      if (done === "conflict") {
        conflicts += 1
        failures += 1
        if (failures > retries) break
        continue
      }
      if (done === 0) break
      failures = 0
      linked += done
    }
  }
  return Object.freeze({ linked, scopes: scopes.length, conflicts })
}

// --------------------------------------------------------------------------------------------------------------- prune

export interface AuditChainPruneStore {
  /** Deletes up to `limit` records without a seal and without a link that are older than the cutoff by the database clock. */
  deleteUnprotectedExpired(olderThanMs: number, limit: number): Promise<number>
  scopes(): Promise<readonly string[]>
  /** The oldest linked records of the scope in sequence order, each flagged by the database clock as expired or not. */
  leading(scope: string, olderThanMs: number, limit: number): Promise<readonly { readonly seq: number; readonly mac: string; readonly expired: boolean }[]>
  /** Deletes the linked records `fromSeq` to `throughSeq` of the scope and records the marker, in one atomic step. */
  deleteThrough(scope: string, throughSeq: number, marker: AuditPruneMarker): Promise<number>
}

/**
 * Prunes the oldest expired prefix of each chain and writes a signed marker for it in the same step, so the verifier can tell the
 * prune from a deletion. Only a prefix is pruned: a gap in the middle of a chain is never created. Records that are sealed but not
 * yet linked are kept until they are linked.
 */
export async function pruneAuditChain(store: AuditChainPruneStore, keyring: AuditKeyring, request: { readonly olderThanMs: number; readonly limit: number }, now: () => number = Date.now): Promise<number> {
  const keyId = keyring.activeKeyId
  const key = await keyring.key(keyId)
  if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  let remaining = request.limit
  let deleted = await store.deleteUnprotectedExpired(request.olderThanMs, remaining)
  remaining -= deleted
  for (const scope of await store.scopes()) {
    if (remaining <= 0) break
    const leading = await store.leading(scope, request.olderThanMs, remaining)
    let through = -1
    for (let index = 0; index < leading.length && leading[index]!.expired; index += 1) through = index
    if (through < 0) continue
    const last = leading[through]!
    const marker = { scope, throughSeq: last.seq, throughMac: last.mac, at: now(), kid: keyId }
    const count = await store.deleteThrough(scope, last.seq, Object.freeze({ ...marker, mac: computePruneMarkerMac(key, keyId, marker) }))
    deleted += count
    remaining -= count
  }
  return deleted
}

// ------------------------------------------------------------------------------------------------------------- anchors

/** Where checkpoints are published: storage the table's writers cannot edit (object lock, a log service, another account). */
export interface AuditAnchorSink { publish(checkpoint: AuditCheckpoint): Promise<void> }

export async function signAuditCheckpoint(keyring: AuditKeyring, args: { scope: string; seq: number; mac: string; at: number }): Promise<AuditCheckpoint> {
  const kid = keyring.activeKeyId
  const key = await keyring.key(kid)
  if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  return Object.freeze({ ...args, kid, sig: computeCheckpointMac(key, kid, args) })
}

/** Publishes the newest link of every scope. Run it often: tail truncation is detected back to the last checkpoint only. */
export async function publishAuditCheckpoints(reader: AuditChainReader, keyring: AuditKeyring, sink: AuditAnchorSink, now: () => number = Date.now): Promise<readonly AuditCheckpoint[]> {
  const published: AuditCheckpoint[] = []
  for (const scope of await reader.scopes()) {
    let after = 0
    let head: AuditChainRow | undefined
    for (;;) {
      const page = await reader.linked(scope, after, 500)
      if (page.length === 0) break
      head = page[page.length - 1]
      after = head!.chainSeq!
    }
    if (!head || head.chainMac === null) continue
    const checkpoint = await signAuditCheckpoint(keyring, { scope, seq: head.chainSeq!, mac: head.chainMac, at: now() })
    await sink.publish(checkpoint)
    published.push(checkpoint)
  }
  const activation = await reader.activation()
  if (activation) {
    const checkpoint = await signAuditCheckpoint(keyring, { scope: AUDIT_ACTIVATION_SCOPE, seq: activation.throughSeq, mac: activation.mac, at: now() })
    await sink.publish(checkpoint)
    published.push(checkpoint)
  }
  return published
}

export function encodeAuditCheckpoint(checkpoint: AuditCheckpoint): string { return JSON.stringify({ scope: checkpoint.scope, seq: checkpoint.seq, mac: checkpoint.mac, at: checkpoint.at, kid: checkpoint.kid, sig: checkpoint.sig }) }
export function decodeAuditCheckpoints(text: string): AuditCheckpoint[] {
  const out: AuditCheckpoint[] = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    const value = JSON.parse(line) as Partial<AuditCheckpoint>
    if (typeof value.scope !== "string" || !Number.isSafeInteger(value.seq) || typeof value.mac !== "string" || !Number.isSafeInteger(value.at) || typeof value.kid !== "string" || typeof value.sig !== "string" || !HEX64.test(value.mac) || !HEX64.test(value.sig)) throw new ConfigurationError("An audit checkpoint line is malformed. Fix: pass the lines a checkpoint publish wrote, unchanged.")
    out.push({ scope: value.scope, seq: value.seq!, mac: value.mac, at: value.at!, kid: value.kid, sig: value.sig })
  }
  return out
}

// -------------------------------------------------------------------------------------------------------------- export

/**
 * A signed export is JSON lines. Each line carries `lineMac`, a keyed hash of the line and of the hash before it, so a line that is
 * edited, removed, reordered or cut off the end (the trailer carries the counts) is detected from the file alone, with the key.
 */
export async function* exportAuditChain(reader: AuditChainReader, keyring: AuditKeyring, options: { readonly pageSize?: number; readonly now?: () => number } = {}): AsyncGenerator<string> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new ConfigurationError("Audit export pageSize must be a positive integer.")
  const keyId = keyring.activeKeyId
  const key = await keyring.key(keyId)
  if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  let prev = AUDIT_CHAIN_GENESIS
  const counts = { records: 0, pending: 0, markers: 0, unsealed: 0 }
  const line = (body: Record<string, unknown>): string => {
    prev = mac(key, "export", [keyId, prev, body])
    return `${JSON.stringify({ ...body, lineMac: prev, lineKid: keyId })}\n`
  }
  yield line({ type: "header", version: AUDIT_CHAIN_VERSION, exportedAt: (options.now ?? Date.now)() })
  const activation = await reader.activation()
  if (activation) yield line({ type: "activation", ...activation })
  for (let afterId: string | null = null; activation;) {
    const rows: readonly AuditChainRow[] = await reader.unsealed(afterId, pageSize)
    for (const row of rows) { counts.unsealed += 1; yield line({ type: "unsealed", id: row.id, createdAtMs: row.createdAtMs, tenantId: row.tenantId }) }
    if (rows.length < pageSize) break
    afterId = rows[rows.length - 1]!.id
  }
  for (const scope of await reader.scopes()) {
    for (const marker of await reader.markers(scope)) { counts.markers += 1; yield line({ type: "marker", ...marker }) }
    let after = 0
    for (;;) {
      const page = await reader.linked(scope, after, pageSize)
      if (page.length === 0) break
      for (const row of page) { counts.records += 1; yield line({ type: "record", row: row }) }
      after = page[page.length - 1]!.chainSeq!
    }
  }
  for (let afterId: string | null = null; ;) {
    const rows: readonly AuditChainRow[] = await reader.pending(afterId, pageSize)
    for (const row of rows) { counts.pending += 1; yield line({ type: "pending", row: row }) }
    if (rows.length < pageSize) break
    afterId = rows[rows.length - 1]!.id
  }
  yield line({ type: "trailer", ...counts })
}

/** Reads an export back as a reader, after checking every line's keyed hash and the trailer. Throws on the first broken line. */
export async function readAuditExport(text: string, keyring: AuditKeyring): Promise<{ reader: AuditChainReader; counts: { records: number; pending: number; markers: number; unsealed: number } }> {
  const lines = text.split("\n").filter((entry) => entry.trim() !== "")
  let prev = AUDIT_CHAIN_GENESIS
  const linked = new Map<string, AuditChainRow[]>()
  const markers = new Map<string, AuditPruneMarker[]>()
  const pending: AuditChainRow[] = []
  const counts = { records: 0, pending: 0, markers: 0, unsealed: 0 }
  const unsealed: AuditChainRow[] = []
  let activation: AuditPruneMarker | undefined
  let trailer: { records?: unknown; pending?: unknown; markers?: unknown; unsealed?: unknown } | undefined
  for (const [index, entry] of lines.entries()) {
    if (trailer) throw new ConfigurationError(`Audit export line ${index + 1} follows the trailer. Fix: export again; a valid export ends at its trailer.`)
    const parsed = JSON.parse(entry) as Record<string, unknown>
    const { lineMac, lineKid, ...body } = parsed
    const key = typeof lineKid === "string" ? await keyring.key(lineKid) : undefined
    if (!key || typeof lineMac !== "string" || lineMac !== mac(key, "export", [lineKid, prev, body])) throw new ConfigurationError(`Audit export line ${index + 1} fails its keyed hash: the export was edited, reordered or truncated. Fix: export again from the database and keep the file read-only.`)
    prev = lineMac
    if (index === 0 && body.type !== "header") throw new ConfigurationError("The audit export does not start with its header. Fix: pass the whole file that `audit export` wrote.")
    if (body.type === "record") { const row = body.row as AuditChainRow; counts.records += 1; const scope = row.chainScope ?? auditChainScope(row.tenantId); linked.set(scope, [...(linked.get(scope) ?? []), row]) }
    else if (body.type === "pending") { counts.pending += 1; pending.push(body.row as AuditChainRow) }
    else if (body.type === "marker") { counts.markers += 1; const { type: _type, ...marker } = body; markers.set(marker.scope as string, [...(markers.get(marker.scope as string) ?? []), marker as unknown as AuditPruneMarker]) }
    else if (body.type === "activation") { const { type: _type, ...marker } = body; activation = marker as unknown as AuditPruneMarker }
    else if (body.type === "unsealed") { counts.unsealed += 1; unsealed.push({ id: body.id as string, createdAtMs: body.createdAtMs as number, tenantId: (body.tenantId as string | null) ?? null } as AuditChainRow) }
    else if (body.type === "trailer") trailer = body
  }
  if (!trailer) throw new ConfigurationError("The audit export has no trailer: it was cut off. Fix: export again and check that the write finished.")
  if (trailer.records !== counts.records || trailer.pending !== counts.pending || trailer.markers !== counts.markers || trailer.unsealed !== counts.unsealed) throw new ConfigurationError("The audit export trailer disagrees with its lines. Fix: export again; do not edit the file.")
  const reader: AuditChainReader = {
    scopes: async () => [...new Set([...linked.keys(), ...markers.keys()])],
    linked: async (scope, afterSeq, limit) => (linked.get(scope) ?? []).filter((row) => row.chainSeq! > afterSeq).sort((a, b) => a.chainSeq! - b.chainSeq!).slice(0, limit),
    pending: async (afterId, limit) => pending.filter((row) => afterId === null || row.id > afterId).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit),
    markers: async (scope) => markers.get(scope) ?? [],
    unprotected: async () => ({ count: 0, newestAtMs: null }),
    activation: async () => activation,
    unsealed: async (afterId, limit) => unsealed.filter((row) => afterId === null || row.id > afterId).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit),
  }
  return { reader, counts }
}

/** Verifies an export file on its own: the same walk as the database verifier, over the exported rows. */
export async function verifyAuditExport(text: string, keyring: AuditKeyring, options: AuditVerifyOptions = {}): Promise<AuditVerification> {
  const { reader } = await readAuditExport(text, keyring)
  return verifyAuditChain(reader, keyring, options)
}

// ------------------------------------------------------------------------------------------------------------ activation

export interface AuditActivationStore {
  activation(): Promise<AuditPruneMarker | undefined>
  /** Records without a seal and without a link, the first `limit` by id. Adopted records leave this set. */
  unsealed(afterId: string | null, limit: number): Promise<readonly AuditChainRow[]>
  /** Writes each record's seal where it still has none; resolves with how many it wrote. */
  adopt(seals: readonly { readonly id: string; readonly seal: AuditSeal }[]): Promise<number>
  /** Stores the activation record; a second one for the same scope is ignored. */
  writeActivation(marker: AuditPruneMarker): Promise<void>
}

/**
 * Turns protection on, once. Every record already in the table is adopted: it gets a seal like a new record and joins its scope's
 * chain at the next link run, so it is protected from then on. Then the signed activation record is written. From that point a
 * record without a seal is a finding, whatever its timestamp, and the activation record is anchored with the checkpoints so its
 * removal is exposed. Run it once every writer has the sealer: a record an unsealed writer inserts afterwards is a finding.
 */
export async function activateAuditChain(store: AuditActivationStore, keyring: AuditKeyring, options: { readonly pageSize?: number; readonly now?: () => number } = {}): Promise<{ readonly adopted: number; readonly at: number }> {
  const pageSize = options.pageSize ?? DEFAULT_REWRITE_PAGE_SIZE
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new ConfigurationError("Audit activation pageSize must be a positive integer.")
  if (await store.activation()) throw new ConfigurationError("Audit protection is already activated. Fix: use the verify command; activation is written once.")
  const keyId = keyring.activeKeyId
  const key = await keyring.key(keyId)
  if (!key) throw new ConfigurationError("The active audit key is not available. Fix: check the audit keyring configuration.")
  const sealer = createAuditSealer(keyring)
  let adopted = 0
  for (;;) {
    const rows = await store.unsealed(null, pageSize)
    if (rows.length === 0) break
    const written = await store.adopt(await Promise.all(rows.map(async (row) => ({ id: row.id, seal: await sealer.sealRow(row) }))))
    if (written === 0) throw new ConfigurationError("Audit activation made no progress: records could not be sealed. Fix: check that the audit table accepts updates and that no other process is writing unsealed records.")
    adopted += written
  }
  const at = (options.now ?? Date.now)()
  const throughMac = mac(key, "activation", [keyId, at])
  await store.writeActivation({ scope: AUDIT_ACTIVATION_SCOPE, throughSeq: 0, throughMac, at, kid: keyId, mac: computePruneMarkerMac(key, keyId, { scope: AUDIT_ACTIVATION_SCOPE, throughSeq: 0, throughMac, at }) })
  return Object.freeze({ adopted, at })
}
