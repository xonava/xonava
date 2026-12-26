import { describe, expect, it } from "vitest"
import type { IdempotencyAcquireResult, IdempotencyCommitItem, IdempotencyRequest, TransactionalIdempotencyPort } from "../../events/durability/idempotency"
import { createOperationContext } from "../../operation/operationContext"
import { createUnrestrictedMutationPlan } from "../../security"
import { transactionProvider } from "../../admin/__tests__/adminFixtures"
import { createWebhookReceiver, type CreateWebhookReceiverOptions, type ReceivedWebhook } from "../receiver"
import { generateWebhookSecret, signWebhook } from "../signature"
import { requestFor } from "./fixtures"

function memoryIdempotency() {
  const rows = new Map<string, { fingerprint: string; state: "open" | "committed" | "completed"; token: string }>()
  const at = (request: IdempotencyRequest) => `${request.scope}|${request.key}`
  let tokens = 0
  const port: TransactionalIdempotencyPort<unknown> = {
    async acquire(request): Promise<IdempotencyAcquireResult<unknown>> {
      const row = rows.get(at(request))
      if (row === undefined) { const token = `token-${++tokens}`; rows.set(at(request), { fingerprint: request.fingerprint, state: "open", token }); return { outcome: "acquired", token } }
      if (row.fingerprint !== request.fingerprint) return { outcome: "conflict" } as never
      return row.state === "open" ? { outcome: "in-progress" } : { outcome: "replay", result: { status: 200 } }
    },
    async renew() {},
    async complete(completion) { rows.get(at(completion))!.state = "completed" },
    async abandon(lease) { if (rows.get(at(lease))?.state === "open") rows.delete(at(lease)) },
    async markCommittedInTransaction(item: IdempotencyCommitItem) { rows.get(at(item as never))!.state = "committed" },
  }
  return { port, rows }
}

const now = new Date("2030-01-01T00:00:00.000Z")
const seconds = Math.floor(now.getTime() / 1000)

function receiver(overrides: Partial<CreateWebhookReceiverOptions<unknown>> = {}) {
  const secret = generateWebhookSecret()
  const idempotency = memoryIdempotency()
  const handled: ReceivedWebhook[] = []
  const errors: unknown[] = []
  const fail = { times: 0 }
  const options: CreateWebhookReceiverOptions<unknown> = {
    source: "billing",
    secrets: () => [secret],
    environment: createOperationContext({ persistence: transactionProvider(), runtimeCapabilities: { deferredExecution: false, cache: false }, clock: { now: () => now } }),
    identity: ({ operationKey }) => requestFor("t1", operationKey, "billing-system"),
    idempotency: idempotency.port,
    now: () => now,
    onError: (error) => errors.push(error),
    operation: {
      key: "billing.receive",
      kind: "mutation",
      idempotency: { mode: "forbidden" },
      atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async ({ operation }) => ({ allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set<string>() }) }) },
      execute: ({ input }) => {
        if (fail.times-- > 0) throw new Error("handler failed")
        handled.push(input as ReceivedWebhook)
        return { ok: true }
      },
    },
    ...overrides,
  }
  const service = createWebhookReceiver(options)
  const send = (message: { id?: string; body?: string; timestamp?: number; secret?: string; headers?: (headers: Headers) => void; sentBody?: string } = {}) => {
    const body = message.body ?? '{"invoice":"i1"}'
    const headers = new Headers(signWebhook({ id: message.id ?? "msg_1", timestamp: message.timestamp ?? seconds, body, secrets: [message.secret ?? secret] }))
    message.headers?.(headers)
    return service.receive(new Request("https://app.example/hooks/billing", { method: "POST", headers, body: message.sentBody ?? body }))
  }
  return { options, send, service, handled, errors, fail, idempotency, secret }
}

const status = async (response: Promise<Response>) => (await response).status

describe("the webhook receiver", () => {
  it("refuses the old name of the tolerance instead of allowing the default five minutes", () => {
    expect(() => receiver({ toleranceSeconds: 60 } as never)).toThrow(/createWebhookReceiver has the unknown setting "toleranceSeconds".*Fix:.*toleranceMs/)
  })

  it("handles a verified message once and answers a duplicate 200", async () => {
    const r = receiver()
    expect(await status(r.send())).toBe(200)
    const again = await r.send({ timestamp: seconds + 5 })
    expect([again.status, await again.json()]).toEqual([200, { status: "duplicate" }])
    expect(r.handled).toEqual([{ source: "billing", messageId: "msg_1", payload: { invoice: "i1" } }])
  })

  it("lets a failed handling be retried, and never echoes the error", async () => {
    const r = receiver()
    r.fail.times = 1
    const first = await r.send()
    expect(first.status).toBe(500)
    expect(await first.text()).not.toContain("handler failed")
    expect(r.errors).toHaveLength(1)
    expect(await status(r.send())).toBe(200)
    expect(r.handled).toHaveLength(1)
  })

  it("answers every verification failure with the same 401 and runs nothing", async () => {
    const r = receiver()
    const failures = [
      r.send({ sentBody: '{"invoice":"i2"}' }),
      r.send({ timestamp: seconds - 301 }),
      r.send({ timestamp: seconds + 301 }),
      r.send({ secret: generateWebhookSecret() }),
      r.send({ headers: (headers) => headers.append("webhook-signature", "v1,AAAA") }),
      r.send({ headers: (headers) => headers.append("webhook-id", "msg_1") }),
      r.send({ headers: (headers) => headers.delete("webhook-timestamp") }),
    ]
    const bodies = await Promise.all((await Promise.all(failures)).map(async (response) => [response.status, await response.text()]))
    expect(new Set(bodies.map((entry) => JSON.stringify(entry)))).toEqual(new Set([JSON.stringify([401, '{"error":"unauthorized"}'])]))
    expect(r.handled).toEqual([])
    expect(r.idempotency.rows.size).toBe(0)
  })

  it("accepts any of several secrets", async () => {
    const next = generateWebhookSecret()
    const old = generateWebhookSecret()
    const r = receiver({ secrets: async () => [old, next] })
    expect(await status(r.send({ secret: next }))).toBe(200)
    expect(await status(r.send({ id: "msg_2", secret: old }))).toBe(200)
  })

  it("limits the body, requires POST and JSON, and refuses a reused id with another body", async () => {
    const r = receiver({ maxBodyBytes: 40 })
    expect(await status(r.send({ body: JSON.stringify({ long: "x".repeat(60) }) }))).toBe(413)
    expect(await status(r.service.receive(new Request("https://app.example/h", { method: "GET" })))).toBe(405)
    expect(await status(r.send({ body: "not json" }))).toBe(400)
    expect(await status(r.send())).toBe(200)
    expect(await status(r.send({ body: '{"invoice":"other"}' }))).toBe(409)
    expect(r.handled).toHaveLength(1)
  })

  it("asks for a retry while the same message is being handled", async () => {
    const r = receiver()
    r.fail.times = 1
    r.idempotency.port.abandon = async () => {}
    await r.send()
    expect(await status(r.send())).toBe(409)
  })

  it("takes another provider's verifier and treats a throwing one as unverified", async () => {
    const custom = receiver({ verifier: { verify: ({ headers }) => (headers.get("x-token") === "ok" ? { messageId: "evt-9" } : null) } })
    expect(await status(custom.send({ headers: (headers) => headers.set("x-token", "ok") }))).toBe(200)
    expect(custom.handled[0]!.messageId).toBe("evt-9")
    const broken = receiver({ verifier: { verify: () => { throw new Error("boom") } } })
    expect(await status(broken.send())).toBe(401)
    const failing = receiver({ secrets: () => { throw new Error("secret store down") } })
    expect(await status(failing.send())).toBe(500)
  })

  it("refuses a store that cannot commit the receipt with the write, and a read operation", () => {
    const { acquire, renew, complete } = memoryIdempotency().port
    expect(() => receiver({ idempotency: { acquire, renew, complete } })).toThrow(/commit a receipt/)
    const unpaired = { ...receiver().options.operation, atomicity: undefined } as never
    expect(() => receiver({ operation: unpaired })).toThrow(/commit the receipt with the write/)
    expect(() => receiver({ source: "" })).toThrow(/source/)
    expect(() => receiver({ operation: { kind: "read" } as never })).toThrow(/mutation/)
  })
})
