import { describe, expect, it, vi } from "vitest"
import { testAuthority, testProvenance } from "../../execution/__tests__/authorityFixtures"
import {
  DurableExecutionAuthorityError,
  createDurableExecutionAuthority,
  createFactBackedAuthorityRevalidator,
  deriveDurableExecutionAuthority,
  decodeDurableExecutionAuthority,
  decodeStoredExecutionAuthority,
  durableProvenanceFromRequest,
  encodeDurableExecutionAuthority,
  executionAuthorityBasisFromPlan,
  isDurableExecutionAuthority,
  isIssuedDurableExecutionAuthority,
  assertIssuedDurableExecutionAuthority,
  resolveRunAuthority,
  revalidateStoredExecutionAuthority,
  validateDurableExecutionAuthority,
  type DurableExecutionAuthorityV1,
} from "../durableExecutionAuthority"
import { createAuthorizedExecutionPlan } from "../authorizedExecutionPlan"
import { ForbiddenError, UnavailableError } from "../../domain/errors"

const TENANT = { kind: "tenant", tenantId: "a" } as const
const NOW = new Date("2026-03-10T12:00:00.000Z")
const raw = (value: DurableExecutionAuthorityV1): Record<string, unknown> => JSON.parse(JSON.stringify(value)) as Record<string, unknown>
const withField = (key: string, value: unknown): Record<string, unknown> => ({ ...raw(testAuthority(TENANT)), [key]: value })

describe("authority identity checks", () => {
  it("recognises issued and decoded authorities, and nothing else", () => {
    const issued = testAuthority(TENANT)
    const decoded = decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(issued))
    expect(isDurableExecutionAuthority(issued)).toBe(true)
    expect(isDurableExecutionAuthority(decoded)).toBe(true)
    expect(isIssuedDurableExecutionAuthority(issued)).toBe(true)
    expect(isIssuedDurableExecutionAuthority(decoded)).toBe(false)
    for (const other of [null, undefined, 1, "x", true, {}, [], { ...issued }, raw(issued), Object.freeze(raw(issued))]) {
      expect(isDurableExecutionAuthority(other)).toBe(false)
      expect(isIssuedDurableExecutionAuthority(other)).toBe(false)
    }
    expect(() => assertIssuedDurableExecutionAuthority(issued)).not.toThrow()
    expect(() => assertIssuedDurableExecutionAuthority(decoded, "Thing")).toThrow(/^Thing must be issued/)
    expect(() => assertIssuedDurableExecutionAuthority(null)).toThrow(/^execution authority must be issued/)
  })
})

describe("causation and basis validation", () => {
  const causations: Array<[string, Record<string, unknown>]> = [
    ["operation", { kind: "operation", operationId: "op" }],
    ["operation with key", { kind: "operation", operationId: "op", operationKey: "k" }],
    ["job", { kind: "job", jobId: "j" }],
    ["schedule", { kind: "schedule", scheduleId: "s" }],
    ["workflow", { kind: "workflow", workflowId: "w" }],
    ["replay", { kind: "replay", consumerKey: "c", messageId: "m" }],
  ]
  it.each(causations)("accepts %s causation", (_name, causation) => {
    expect(() => validateDurableExecutionAuthority(withField("causation", causation))).not.toThrow()
  })
  it.each(causations)("rejects %s causation with an unknown field, a blank id or a non-string id", (_name, causation) => {
    expect(() => validateDurableExecutionAuthority(withField("causation", { ...causation, extra: 1 }))).toThrow(/unknown field "extra"/)
    for (const key of Object.keys(causation).filter((entry) => entry !== "kind")) {
      expect(() => validateDurableExecutionAuthority(withField("causation", { ...causation, [key]: " " }))).toThrow(new RegExp(`causation\\.${key} must be a non-empty string`))
      expect(() => validateDurableExecutionAuthority(withField("causation", { ...causation, [key]: 5 }))).toThrow(/non-empty string/)
    }
  })
  it("requires the operation id and non-object causation to be rejected", () => {
    expect(() => validateDurableExecutionAuthority(withField("causation", { kind: "operation" }))).toThrow(/operationId/)
    expect(() => validateDurableExecutionAuthority(withField("causation", "operation"))).toThrow(/causation must be an object/)
    expect(() => validateDurableExecutionAuthority(withField("causation", [1]))).toThrow(/causation must be an object/)
    expect(() => validateDurableExecutionAuthority(withField("causation", null))).toThrow(/causation must be an object/)
  })

  const facts = [{ factKey: "f", version: "1", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "transaction-check", checkKey: "c" } }]
  const plan = { kind: "authorization-plan", action: "a", policy: { key: "k", version: 1, digest: "d" }, dynamicFacts: facts }
  it("accepts every basis kind", () => {
    for (const basis of [{ kind: "grant" }, { kind: "system", reason: "nightly" }, plan]) expect(() => validateDurableExecutionAuthority(withField("basis", basis))).not.toThrow()
  })
  it("rejects malformed bases", () => {
    const reject = (basis: unknown, message: RegExp) => expect(() => validateDurableExecutionAuthority(withField("basis", basis))).toThrow(message)
    reject("grant", /basis must be an object/)
    reject([1], /basis must be an object/)
    reject({ kind: "grant", extra: 1 }, /unknown field "extra"/)
    reject({ kind: "system" }, /basis\.reason/)
    reject({ kind: "system", reason: "r", extra: 1 }, /unknown field/)
    reject({ ...plan, extra: 1 }, /unknown field/)
    reject({ ...plan, action: "" }, /basis\.action/)
    reject({ ...plan, policy: { key: "", version: 1, digest: "d" } }, /basis\.policy\.key/)
    reject({ ...plan, policy: { key: "k", version: 1, digest: "" } }, /basis\.policy\.digest/)
    reject({ ...plan, policy: { key: "k", version: 1.5, digest: "d" } }, /policy\.version/)
    reject({ ...plan, policy: { key: "k", version: 1, digest: "d", extra: 1 } }, /unknown field/)
    reject({ ...plan, dynamicFacts: "none" }, /dynamicFacts must be an array/)
    reject({ ...plan, dynamicFacts: [{ factKey: "f" }] }, /dynamic fact/)
    reject({ ...plan, dynamicFacts: [{ factKey: "f", version: "1", observedAt: "2026-01-01T00:00:00.000Z" }] }, /revalidation strategy/)
  })
  it("accepts exactly 64 dynamic facts", () => {
    const many = Array.from({ length: 64 }, (_, i) => ({ ...facts[0]!, factKey: `f${i}` }))
    expect(() => validateDurableExecutionAuthority(withField("basis", { ...plan, dynamicFacts: many }))).not.toThrow()
  })
})

describe("revalidation validation", () => {
  it("accepts every method and rejects extras", () => {
    const basis = { kind: "authorization-plan", action: "a", policy: { key: "k", version: 1, digest: "d" }, dynamicFacts: [] }
    for (const method of ["authorization-facts", "authorizer", "identity-active"]) {
      expect(() => validateDurableExecutionAuthority({ ...withField("basis", basis), revalidation: { kind: "revalidate-on-run", method } })).not.toThrow()
    }
    expect(() => validateDurableExecutionAuthority(withField("revalidation", { kind: "none", method: "authorizer" }))).toThrow(/unknown field/)
    expect(() => validateDurableExecutionAuthority(withField("revalidation", { kind: "revalidate-on-run", method: "authorizer", extra: 1 }))).toThrow(/unknown field/)
    expect(() => validateDurableExecutionAuthority(withField("revalidation", { kind: "revalidate-on-run" }))).toThrow(/method is invalid/)
    expect(() => validateDurableExecutionAuthority(withField("revalidation", { kind: "revalidate-on-run", method: 5 }))).toThrow(/method is invalid/)
    expect(() => validateDurableExecutionAuthority(withField("revalidation", "none"))).toThrow(/revalidation must be an object/)
    expect(() => validateDurableExecutionAuthority(withField("revalidation", { kind: "revalidate-on-run", method: "authorization-facts" }))).toThrow(/requires an authorization-plan basis/)
  })
})

describe("top-level validation", () => {
  it("rejects the wrong shape with specific messages", () => {
    expect(() => validateDurableExecutionAuthority(null)).toThrow(/^execution authority must be an object/)
    expect(() => validateDurableExecutionAuthority([])).toThrow(/^execution authority must be an object/)
    expect(() => validateDurableExecutionAuthority(withField("provenance", 3))).toThrow(/provenance must be an object/)
    expect(() => validateDurableExecutionAuthority(withField("provenance", [1]))).toThrow(/provenance must be an object/)
    expect(() => validateDurableExecutionAuthority(withField("issuedAt", 5))).toThrow(/issuedAt must be an RFC 3339 UTC instant/)
    expect(() => validateDurableExecutionAuthority(withField("issuedAt", "2026-02-30T00:00:00.000Z"))).toThrow(/issuedAt/)
    expect(() => validateDurableExecutionAuthority(withField("formatVersion", 1.5))).toThrow(/version 1.5 is not supported/)
    expect(() => validateDurableExecutionAuthority(withField("definitionVersion", 1.5))).toThrow(/definitionVersion/)
    expect(() => validateDurableExecutionAuthority(withField("definitionVersion", "1"))).toThrow(/definitionVersion/)
  })
  it("rejects identifiers over 512 bytes and accepts exactly 512", () => {
    const at = (size: number) => withField("causation", { kind: "job", jobId: "j".repeat(size) })
    expect(() => validateDurableExecutionAuthority(at(512))).not.toThrow()
    expect(() => validateDurableExecutionAuthority(at(513))).toThrow(/jobId exceeds 512 bytes/)
    expect(() => validateDurableExecutionAuthority(withField("causation", { kind: "job", jobId: "é".repeat(257) }))).toThrow(/exceeds 512 bytes/)
  })
  it("accepts a scope narrowing (platform to tenant) and rejects the reverse", () => {
    const platform = { kind: "platform", platformKey: "main" } as const
    expect(() => validateDurableExecutionAuthority(raw(testAuthority(TENANT, { provenanceScope: platform })))).not.toThrow()
    const reversed = raw(testAuthority(platform, { provenanceScope: platform }))
    const tenantProvenance = raw(testAuthority(TENANT))
    expect(() => validateDurableExecutionAuthority({ ...reversed, provenance: tenantProvenance.provenance })).toThrow(/cannot widen or rebind/)
  })
  it("decodes strings and objects alike, and checks the size of text before parsing", () => {
    const text = encodeDurableExecutionAuthority(testAuthority(TENANT))
    expect(decodeDurableExecutionAuthority(text)).toEqual(decodeDurableExecutionAuthority(JSON.parse(text)))
    expect(() => decodeDurableExecutionAuthority(`${"x".repeat(131_072)}x`)).toThrow(/larger than 131072 bytes/)
    expect(() => decodeDurableExecutionAuthority({ format: "framework.execution-authority", formatVersion: 1 })).toThrow()
    expect(decodeStoredExecutionAuthority(text)).toEqual(decodeDurableExecutionAuthority(text))
    expect(decodeStoredExecutionAuthority(JSON.parse(text))).toEqual(decodeDurableExecutionAuthority(text))
    expect(Object.isFrozen(decodeDurableExecutionAuthority(text).provenance)).toBe(true)
  })
  it("encodes only valid authorities, canonically", () => {
    const authority = testAuthority(TENANT)
    const text = encodeDurableExecutionAuthority(authority)
    expect(text).not.toContain(" ")
    expect(text.startsWith('{"basis":')).toBe(true)
    expect(() => encodeDurableExecutionAuthority({ ...authority, definitionVersion: 0 } as never)).toThrow(/definitionVersion/)
  })
})

describe("capture from a request", () => {
  const instant = "2026-01-01T00:00:00.000Z"
  const provenance = testProvenance(TENANT, "alice")
  const authorityOf = (grantExtras: Record<string, unknown> = {}, extras: Record<string, unknown> = {}) => Object.freeze({
    identity: Object.freeze({ actor: provenance.actor, subject: provenance.subject }), correlationId: "corr-1", ...extras,
    grant: Object.freeze({ grantId: "g1", source: provenance.source, target: provenance.target, purpose: "p", reason: "r", issuedAt: instant, policy: provenance.policy, delegationChain: Object.freeze([]), impersonation: { kind: "none" }, ...grantExtras }),
  })
  it("rejects what is not a frozen request with a frozen authority", () => {
    for (const bad of [null, undefined, {}, { authority: authorityOf() }, Object.freeze({}), Object.freeze({ authority: { identity: {}, grant: {} } })]) {
      expect(() => durableProvenanceFromRequest(bad as never)).toThrow(/frozen, validated request context/)
    }
  })
  it("copies the grant, optional expiry and causation faithfully", () => {
    const withBoth = durableProvenanceFromRequest(Object.freeze({ authority: authorityOf({ expiresAt: "2027-01-01T00:00:00.000Z" }, { causationId: "cause-1" }) }) as never)
    expect(withBoth).toMatchObject({ format: "framework.authority-provenance", formatVersion: 1, grantId: "g1", purpose: "p", reason: "r", issuedAt: instant, expiresAt: "2027-01-01T00:00:00.000Z", correlationId: "corr-1", causationId: "cause-1" })
    expect(withBoth.actor).toEqual(provenance.actor)
    const bare = durableProvenanceFromRequest(Object.freeze({ authority: authorityOf() }) as never)
    expect("expiresAt" in bare).toBe(false)
    expect("causationId" in bare).toBe(false)
  })
})

describe("issuing", () => {
  const expiring = { ...testProvenance(TENANT), expiresAt: "2026-03-10T12:00:00.000Z" }
  const issue = (now: Date) => createDurableExecutionAuthority({ from: { provenance: expiring }, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, now })
  it("treats the grant's expiry instant as expired, and one millisecond earlier as live", () => {
    expect(() => issue(new Date("2026-03-10T11:59:59.999Z"))).not.toThrow()
    expect(() => issue(new Date("2026-03-10T12:00:00.000Z"))).toThrow(/grant has expired/)
    expect(() => issue(new Date("2026-03-10T12:00:00.001Z"))).toThrow(/grant has expired/)
  })
  it("derives from a stored authority after the grant expired: the parent was issued while it was live", () => {
    const parent = decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(issue(new Date("2026-03-10T11:00:00.000Z"))))
    const later = new Date("2026-06-01T00:00:00.000Z")
    const child = deriveDurableExecutionAuthority(parent, { causation: { kind: "schedule", scheduleId: "s" }, definitionVersion: 1, now: later })
    expect(child.provenance).toEqual(parent.provenance)
    expect(child.issuedAt).toBe(later.toISOString())
    expect(isIssuedDurableExecutionAuthority(child)).toBe(true)
    // A new authority from the same expired grant is still refused.
    expect(() => issue(later)).toThrow(/grant has expired/)
  })
  it("never lets a derived authority drop, change or relax what its parent requires", () => {
    const from = { provenance: testProvenance(TENANT) }
    const strict = createDurableExecutionAuthority({ from, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, revalidation: { kind: "revalidate-on-run", method: "authorizer" }, now: NOW })
    const derive = (args: Partial<Parameters<typeof deriveDurableExecutionAuthority>[1]>, parent = strict) => deriveDurableExecutionAuthority(parent, { causation: { kind: "job", jobId: "j" }, definitionVersion: 1, now: NOW, ...args })
    expect(() => derive({ revalidation: { kind: "none" } })).toThrow("A derived execution authority cannot drop or change its parent's revalidation")
    expect(() => derive({ revalidation: { kind: "revalidate-on-run", method: "identity-active" } })).toThrow("A derived execution authority cannot drop or change its parent's revalidation")
    expect(() => derive({ definitionVersionRule: "at-least" })).toThrow("A derived execution authority cannot relax its parent's exact definition version rule")
    expect(derive({}).revalidation).toEqual({ kind: "revalidate-on-run", method: "authorizer" })
    expect(derive({ revalidation: { kind: "revalidate-on-run", method: "authorizer" } }).definitionVersionRule).toBe("exact")
    // Tightening is allowed: a parent without revalidation may gain it, and at-least may become exact.
    const loose = createDurableExecutionAuthority({ from, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, definitionVersionRule: "at-least", now: NOW })
    expect(derive({ revalidation: { kind: "revalidate-on-run", method: "authorizer" }, definitionVersionRule: "exact" }, loose)).toMatchObject({ revalidation: { kind: "revalidate-on-run", method: "authorizer" }, definitionVersionRule: "exact" })
  })
  it("uses the clock when no time is given", () => {
    const authority = createDurableExecutionAuthority({ from: { provenance: testProvenance(TENANT) }, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1 })
    expect(Math.abs(Date.parse(authority.issuedAt) - Date.now())).toBeLessThan(5_000)
  })
  it("keeps the options it was given", () => {
    const authority = createDurableExecutionAuthority({ from: { provenance: testProvenance(TENANT) }, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 4, definitionVersionRule: "at-least", revalidation: { kind: "revalidate-on-run", method: "authorizer" }, now: NOW })
    expect(authority).toMatchObject({ definitionVersion: 4, definitionVersionRule: "at-least", revalidation: { kind: "revalidate-on-run", method: "authorizer" }, format: "framework.execution-authority", formatVersion: 1 })
  })
  it("is independent of the provenance the caller later mutates", () => {
    const provenance = testProvenance(TENANT)
    const authority = createDurableExecutionAuthority({ from: { provenance }, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, now: NOW })
    ;(provenance as { grantId: string }).grantId = "changed"
    expect(authority.provenance.grantId).toBe("grant-1")
  })
  it("copies the plan's facts into the basis without sharing them", () => {
    const actor = testProvenance(TENANT).actor
    const fact = { factKey: "membership", version: "2", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "transaction-check", checkKey: "member" } } as const
    const plan = createAuthorizedExecutionPlan({ identity: { actor, subject: actor }, scope: TENANT, action: "ship", operationKind: "mutation", readableFields: new Set(), writableFields: new Set(["a"]), obligations: [], dynamicFacts: [fact], policy: { key: "p", version: 3, digest: "dg" } })
    const basis = executionAuthorityBasisFromPlan(plan)
    expect(basis).toEqual({ kind: "authorization-plan", action: "ship", policy: { key: "p", version: 3, digest: "dg" }, dynamicFacts: [fact] })
    expect(basis.kind === "authorization-plan" && basis.dynamicFacts[0]).not.toBe(plan.dynamicFacts[0])
    const readPlan = createAuthorizedExecutionPlan({ identity: { actor, subject: actor }, scope: TENANT, action: "peek", operationKind: "read", readableFields: new Set(), writableFields: new Set(), obligations: [], dynamicFacts: [{ factKey: "f", version: "1", observedAt: "2026-01-01T00:00:00.000Z" }], policy: { key: "p", version: 1, digest: "d" } })
    const readBasis = executionAuthorityBasisFromPlan(readPlan)
    expect(readBasis.kind === "authorization-plan" && "revalidation" in readBasis.dynamicFacts[0]!).toBe(false)
  })
})

describe("run authority details", () => {
  const base = { stored: null, recordScope: TENANT, recordDefinitionVersion: 1, runDefinitionVersion: 1 } as const
  it("describes the legacy identity and reads the clock once, only when needed", () => {
    const now = vi.fn(() => NOW)
    const context = resolveRunAuthority({ ...base, legacy: { mode: "system-identity", identityId: "bot" }, now })
    expect(now).toHaveBeenCalledOnce()
    expect(context.identity.actor.authentication).toEqual({ kind: "authenticated", method: "legacy-row-migration", authenticatedAt: NOW.toISOString() })
    expect(context.identity.actor).toBe(context.identity.subject)
    expect(Object.isFrozen(context)).toBe(true)
    expect(Object.isFrozen(context.identity)).toBe(true)
    expect(context.scopeId).toBe(testAuthority(TENANT).scopeId)
    const stored = vi.fn(() => NOW)
    resolveRunAuthority({ ...base, stored: testAuthority(TENANT), now: stored })
    expect(stored).not.toHaveBeenCalled()
  })
  it("names the failure in the error code and message", () => {
    const fail = (over: Partial<Parameters<typeof resolveRunAuthority>[0]>): DurableExecutionAuthorityError => {
      try { resolveRunAuthority({ ...base, now: () => NOW, ...over }) } catch (error) { return error as DurableExecutionAuthorityError }
      throw new Error("expected a failure")
    }
    const missing = fail({})
    expect(missing).toBeInstanceOf(DurableExecutionAuthorityError)
    expect(missing).toMatchObject({ code: "AUTHORITY_MISSING", kind: "permanent", name: "DurableExecutionAuthorityError" })
    expect(missing.message).toMatch(/^AUTHORITY_MISSING: the record has no stored execution authority/)
    expect(missing.message).toMatch(/legacyAuthority/)
    expect(fail({ stored: { nope: true } as never })).toMatchObject({ code: "AUTHORITY_INVALID" })
    expect(fail({ stored: { nope: true } as never }).message).toMatch(/the stored execution authority is invalid: /)
    const wrongScope = fail({ stored: testAuthority(TENANT), recordScope: { kind: "tenant", tenantId: "b" } })
    expect(wrongScope).toMatchObject({ code: "AUTHORITY_SCOPE_MISMATCH" })
    expect(wrongScope.message).toMatch(/different scope than the record/)
    const recordVersion = fail({ stored: testAuthority(TENANT, { definitionVersion: 2 }), recordDefinitionVersion: 1 })
    expect(recordVersion.message).toMatch(/issued for definition version 2, but the record is version 1/)
    const exact = fail({ stored: testAuthority(TENANT, { definitionVersionRule: "exact" }), runDefinitionVersion: 2 })
    expect(exact.message).toMatch(/version 1 \(exact\); definition version 2 may not run it/)
    const older = fail({ stored: testAuthority(TENANT, { definitionVersion: 3, definitionVersionRule: "at-least" }), recordDefinitionVersion: 3, runDefinitionVersion: 2 })
    expect(older.message).toMatch(/version 3 \(at-least\); definition version 2 may not run it/)
  })
  it("treats an equal version as satisfying at-least, and a same-version run as satisfying exact", () => {
    expect(resolveRunAuthority({ ...base, stored: testAuthority(TENANT, { definitionVersionRule: "at-least" }), now: () => NOW }).source).toBe("stored")
    expect(resolveRunAuthority({ ...base, stored: testAuthority(TENANT, { definitionVersionRule: "exact" }), now: () => NOW }).source).toBe("stored")
  })
})

describe("revalidation details", () => {
  const context = (revalidation: Parameters<typeof testAuthority>[1] extends infer T ? T : never) => resolveRunAuthority({ stored: testAuthority(TENANT, revalidation), recordScope: TENANT, recordDefinitionVersion: 1, runDefinitionVersion: 1, now: () => NOW })
  const work = { kind: "job", id: "j", type: "t", version: 1 } as const
  const policy = { revalidation: { kind: "revalidate-on-run", method: "authorizer" } } as const
  const denial = async (promise: Promise<void>): Promise<DurableExecutionAuthorityError> => promise.then(() => { throw new Error("expected a denial") }, (error: unknown) => error as DurableExecutionAuthorityError)

  it("returns for a legacy context and for the none policy, without calling the revalidator", async () => {
    const revalidate = vi.fn(async () => false)
    const legacy = resolveRunAuthority({ stored: null, recordScope: TENANT, recordDefinitionVersion: 1, runDefinitionVersion: 1, legacy: { mode: "system-identity", identityId: "bot" }, now: () => NOW })
    await expect(revalidateStoredExecutionAuthority(legacy, work, { revalidate })).resolves.toBeUndefined()
    await expect(revalidateStoredExecutionAuthority(context({}), work, { revalidate })).resolves.toBeUndefined()
    expect(revalidate).not.toHaveBeenCalled()
  })
  it("passes the authority, method, work and signal to the revalidator", async () => {
    const revalidate = vi.fn(async (..._args: unknown[]) => true)
    const controller = new AbortController()
    await revalidateStoredExecutionAuthority(context(policy), work, { revalidate }, controller.signal)
    expect(revalidate).toHaveBeenCalledWith(expect.objectContaining({ method: "authorizer", work, signal: controller.signal, authority: expect.objectContaining({ definitionVersion: 1 }) }))
    await revalidateStoredExecutionAuthority(context(policy), work, { revalidate })
    expect("signal" in (revalidate.mock.calls[1]![0] as object)).toBe(false)
  })
  it("reports a revalidator that could not answer as retryable, and every real denial as permanent", async () => {
    const unavailable = await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => { throw new UnavailableError("facts store is down") } }))
    expect(unavailable).toMatchObject({ code: "AUTHORITY_REVALIDATION_UNAVAILABLE", kind: "retryable" })
    expect(unavailable.message).toBe("AUTHORITY_REVALIDATION_UNAVAILABLE: revalidation (authorizer) failed: facts store is down")
    const aborted = new AbortController()
    aborted.abort()
    expect(await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => { throw new Error("cancelled") } }, aborted.signal))).toMatchObject({ code: "AUTHORITY_REVALIDATION_UNAVAILABLE", kind: "retryable" })
    // An ordinary throw, a non-retryable framework error and a false answer still deny for good.
    expect(await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => { throw new Error("bug") } }))).toMatchObject({ code: "AUTHORITY_REVALIDATION_DENIED", kind: "permanent" })
    expect(await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => { throw new ForbiddenError("no") } }))).toMatchObject({ code: "AUTHORITY_REVALIDATION_DENIED", kind: "permanent" })
    expect(await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => false }))).toMatchObject({ code: "AUTHORITY_REVALIDATION_DENIED", kind: "permanent" })
    expect(await denial(revalidateStoredExecutionAuthority(context(policy), work, undefined))).toMatchObject({ code: "AUTHORITY_REVALIDATOR_MISSING", kind: "permanent" })
  })
  it("denies with a coded error for false, non-true, thrown and missing", async () => {
    const missing = await denial(revalidateStoredExecutionAuthority(context(policy), work, undefined))
    expect(missing).toMatchObject({ code: "AUTHORITY_REVALIDATOR_MISSING" })
    expect(missing.message).toMatch(/requires authorizer revalidation but no authorityRevalidator is configured/)
    const denied = await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => false }))
    expect(denied).toMatchObject({ code: "AUTHORITY_REVALIDATION_DENIED" })
    expect(denied.message).toMatch(/revalidation \(authorizer\) denied the authority/)
    const truthy = await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => "yes" as never }))
    expect(truthy.code).toBe("AUTHORITY_REVALIDATION_DENIED")
    const thrown = await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => { throw new Error("idp down") } }))
    expect(thrown.message).toMatch(/revalidation \(authorizer\) failed: idp down/)
    expect((thrown.cause as Error).message).toBe("idp down")
    const nonError = await denial(revalidateStoredExecutionAuthority(context(policy), work, { revalidate: async () => { throw "plain" } }))
    expect(nonError.message).toMatch(/failed: plain/)
  })
})

describe("fact-backed revalidator details", () => {
  const predicate = { factKey: "p", version: "1", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "mutation-predicate", field: "x", expectedValue: 1 } } as const
  const check = { factKey: "c", version: "1", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "transaction-check", checkKey: "k" } } as const
  const authority = testAuthority(TENANT, { basis: { kind: "authorization-plan", action: "a", policy: { key: "p", version: 1, digest: "d" }, dynamicFacts: [predicate, check] }, revalidation: { kind: "revalidate-on-run", method: "authorization-facts" } })
  const work = { kind: "workflow", id: "w", type: "t", version: 1 } as const

  it("hands the revalidator an abort signal, persistence and the operation id, and stops at the first failed fact", async () => {
    const second = { ...check, factKey: "c2" }
    const multi = testAuthority(TENANT, { basis: { kind: "authorization-plan", action: "a", policy: { key: "p", version: 1, digest: "d" }, dynamicFacts: [check, second] }, revalidation: { kind: "revalidate-on-run", method: "authorization-facts" } })
    const persistence = {} as never
    const revalidate = vi.fn(async (..._args: unknown[]) => false)
    expect(await createFactBackedAuthorityRevalidator({ facts: { revalidate }, persistence }).revalidate({ authority: multi, method: "authorization-facts", work })).toBe(false)
    expect(revalidate).toHaveBeenCalledTimes(1)
    const call = revalidate.mock.calls[0]![0] as { persistence: unknown; signal: AbortSignal; operationId: string }
    expect(call.persistence).toBe(persistence)
    expect(call.signal).toBeInstanceOf(AbortSignal)
    expect(call.operationId).toBe("op-1")
    const controller = new AbortController()
    await createFactBackedAuthorityRevalidator({ facts: { revalidate }, persistence }).revalidate({ authority: multi, method: "authorization-facts", work, signal: controller.signal })
    expect((revalidate.mock.calls[1]![0] as { signal: AbortSignal }).signal).toBe(controller.signal)
  })
  it("skips mutation predicates but checks every other fact", async () => {
    const seen: string[] = []
    const ok = await createFactBackedAuthorityRevalidator({ facts: { revalidate: async (request) => { seen.push(request.fact.factKey); return true } }, persistence: {} as never }).revalidate({ authority, method: "authorization-facts", work })
    expect(ok).toBe(true)
    expect(seen).toEqual(["c"])
  })
  it("does not vouch for an authority when no fact could be rechecked", async () => {
    const basis = (dynamicFacts: readonly unknown[]) => ({ kind: "authorization-plan", action: "a", policy: { key: "p", version: 1, digest: "d" }, dynamicFacts }) as never
    const factsOnRun = { kind: "revalidate-on-run", method: "authorization-facts" } as const
    // Capture refuses the combination outright: a mutation-predicate fact cannot be rechecked by a worker.
    expect(() => testAuthority(TENANT, { basis: basis([predicate]), revalidation: factsOnRun })).toThrow(/requires a dynamic fact that can be rechecked at run time/)
    expect(() => testAuthority(TENANT, { basis: basis([]), revalidation: factsOnRun })).toThrow(/requires a dynamic fact that can be rechecked at run time/)
    // An authority stored before that rule still decodes, and the revalidator answers no without calling the host.
    const stored = decodeDurableExecutionAuthority(JSON.stringify({ ...raw(authority), basis: { ...(raw(authority).basis as object), dynamicFacts: [predicate] } }))
    const revalidate = vi.fn(async () => true)
    expect(await createFactBackedAuthorityRevalidator({ facts: { revalidate }, persistence: {} as never }).revalidate({ authority: stored, method: "authorization-facts", work })).toBe(false)
    expect(revalidate).not.toHaveBeenCalled()
  })
  it("requires strict true from the fact revalidator", async () => {
    expect(await createFactBackedAuthorityRevalidator({ facts: { revalidate: async () => 1 as never }, persistence: {} as never }).revalidate({ authority, method: "authorization-facts", work })).toBe(false)
  })
})
