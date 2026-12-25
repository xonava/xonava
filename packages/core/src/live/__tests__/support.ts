import { vi } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "../../domain"
import type { TimerClock } from "../../kernel/clock"
import type { TelemetryEvent } from "../../telemetry"
import { createInMemoryLiveBus, createLiveHub, defineLiveTopic, liveId, type LiveConnection, type LiveConnectionState, type LiveHubOptions, type LiveServerFrame } from ".."

export const START = Date.parse("2026-01-01T00:00:00.000Z")

/** A clock whose timers run only when the test moves time, each at its own time. */
export class ManualClock implements TimerClock {
  time = START
  private next = 1
  readonly timers = new Map<number, { at: number; callback: () => void }>()
  now(): Date { return new Date(this.time) }
  setTimeout(callback: () => void, ms: number): unknown { const id = this.next++; this.timers.set(id, { at: this.time + ms, callback }); return id }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number) }
  async advance(ms: number): Promise<void> {
    const end = this.time + ms
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (!due) break
      this.timers.delete(due[0])
      this.time = Math.max(this.time, due[1].at)
      due[1].callback()
      await settle()
    }
    this.time = end
    await settle()
  }
}

export const settle = async (): Promise<void> => { for (let index = 0; index < 60; index++) await Promise.resolve() }

export interface Caller { readonly id?: string; readonly tenant?: string; readonly session?: string; readonly subject?: string; readonly expiresAt?: number; readonly anonymous?: boolean }

export const scopeOf = (tenantId = "t1") => encodeExecutionScopeId({ kind: "tenant", tenantId })

export function contextOf(caller: Caller = {}): RequestContext {
  const scope = { kind: "tenant" as const, tenantId: caller.tenant ?? "t1" }
  const scopeId = encodeExecutionScopeId(scope)
  const principal = (id: string) => caller.anonymous
    ? { id, kind: "anonymous" as const, authentication: { kind: "anonymous" as const } }
    : { id, kind: "human" as const, authentication: { kind: "authenticated" as const, method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z", ...(caller.session ? { sessionId: caller.session } : {}) } }
  const actor = principal(caller.id ?? "u1")
  const subject = caller.subject ? principal(caller.subject) : actor
  const target = { scope, scopeId }
  return freezeRequestContext({
    requestId: "r1", correlationId: "c1", identity: { actor, subject }, scope, scopeId,
    authority: {
      identity: { actor, subject }, correlationId: "c1",
      grant: {
        grantId: "g1", source: { kind: "authority", target }, target, purpose: "live", reason: "test", issuedAt: "2025-12-31T00:00:00.000Z",
        ...(caller.expiresAt === undefined ? {} : { expiresAt: new Date(caller.expiresAt).toISOString() }),
        policy: { policyKey: "p", policyVersion: 1, policyDigest: `sha256:${"a".repeat(64)}`, evaluatedAt: "2025-12-31T00:00:00.000Z", authorizationModel: "continuous" }, delegationChain: [],
        impersonation: caller.subject ? { kind: "explicit", actorId: actor.id, subjectId: subject.id, grantId: "g1" } : { kind: "none" },
      },
    },
    route: { routeKey: "live", operationKey: "live.open", definitionVersion: 1 }, signal: new AbortController().signal,
  } as RequestContext, new Date(START - 1000))
}

export class FakeSocket implements LiveConnection {
  readonly frames: LiveServerFrame[] = []
  closedWith: number | undefined
  reason: string | undefined
  closes = 0
  buffered = 0
  activity: number | undefined
  state: LiveConnectionState | undefined
  persistFails = false
  send(text: string): void {
    if (this.closedWith !== undefined) throw new Error("sent after close")
    this.frames.push(JSON.parse(text) as LiveServerFrame)
  }
  close(code: number, reason: string): void { this.closes++; this.closedWith = code; this.reason = reason }
  bufferedAmount(): number { return this.buffered }
  lastActivityAt(): number | undefined { return this.activity }
  persist(state: LiveConnectionState): void {
    if (this.persistFails) throw new Error("too large")
    this.state = JSON.parse(JSON.stringify(state)) as LiveConnectionState
  }
  get types(): string[] { return this.frames.map((frame) => frame.type) }
  last(): LiveServerFrame | undefined { return this.frames.at(-1) }
}

export function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

export function world(options: Partial<LiveHubOptions> = {}) {
  const clock = new ManualClock()
  const events: TelemetryEvent[] = []
  const metrics: [string, number, unknown][] = []
  const authorize = vi.fn<(context: RequestContext, params: Readonly<Record<string, string>>, io: { signal: AbortSignal }) => boolean | Promise<boolean>>(() => true)
  const orders = defineLiveTopic({ name: "orders", params: { id: liveId }, authorize })
  const all = defineLiveTopic({ name: "orders.all", params: {}, authorize: () => true })
  const bus = options.bus ?? createInMemoryLiveBus()
  const hub = createLiveHub({
    bus, topics: [orders, all], clock, random: () => 0, telemetry: { emit: (event) => { events.push(event) } },
    metrics: { record: (metric, value, labels) => { metrics.push([metric.name, value, labels]) } }, ...options,
  })
  const connect = async (caller: Caller | (() => Promise<RequestContext>) = {}, socket = new FakeSocket()) => {
    const resolve = vi.fn(typeof caller === "function" ? caller : async () => contextOf(caller))
    const admission = await hub.admit(resolve)
    const handle = admission.open(socket)
    const send = (frame: unknown) => handle.receive(typeof frame === "string" ? frame : JSON.stringify(frame))
    const subscribe = (sub = "a", id = "o1") => send({ type: "subscribe", sub, topic: "orders", params: { id } })
    return { socket, handle, send, subscribe, resolve }
  }
  const signal = (id = "o1", extra: { kind?: string; id?: string; tenant?: string } = {}) =>
    bus.publish(scopeOf(extra.tenant), [{ topic: `orders?id=${id}`, kind: extra.kind ?? "changed", ...(extra.id ? { id: extra.id } : {}) }])
  return { clock, events, metrics, authorize, orders, all, bus, hub, connect, signal }
}
