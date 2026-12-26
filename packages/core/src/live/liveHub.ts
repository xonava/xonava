import { encodeExecutionScopeId } from "../domain/executionScope"
import { ConfigurationError, ForbiddenError, FrameworkCoreError, RateLimitError, TimeoutError, UnauthorizedError, UnavailableError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import { systemClock, type TimerClock } from "../kernel/clock"
import { waitForBestEffort } from "../resilience/bestEffort"
import { emitTelemetry, type TelemetryAttributeValue, type TelemetryPort, type TelemetrySeverity } from "../telemetry/telemetry"
import { METRIC_NAMES, recordMetric, type MetricsPort } from "../telemetry/metrics"
import type { LiveBus, LiveMessage } from "./liveBus"
import { settingsWithDefaults } from "../domain/settings"
import { LIVE_LIMIT_RULES, LIVE_TIMING_RULES, type LiveLimits, type LiveTimings } from "./liveLimits"
import { readLiveControl, revokeLiveConnections, type LiveRevocation } from "./liveMessage"
import { LIVE_CLOSE_CODES, encodeLiveServerFrame, parseLiveClientFrame, type LiveCloseReason, type LiveServerFrame } from "./liveProtocol"
import { LiveTopicRegistry, type LiveTopic, type ResolvedLiveTopic } from "./liveTopic"

/** One socket, as the hub sees it. An adapter translates its socket to this and nothing more. */
export interface LiveConnection {
  send(text: string): void
  close(code: number, reason: string): void
  /** Bytes accepted by `send` that have not left the process. Without it a slow client is not detected. */
  bufferedAmount?(): number
  /** When the transport last heard from the client without telling the hub (an automatic answer to a ping), in epoch ms. */
  lastActivityAt?(): number | undefined
  /**
   * Keeps what `restore` needs after the process lost its memory. Called before the client is told of the change. If it throws, a
   * new subscription is refused with `limit`.
   */
  persist?(state: LiveConnectionState): void
}

/** The plain JSON of one connection. It holds no permission: a restored connection is checked before anything is sent. */
export interface LiveConnectionState {
  readonly scopeId: string
  /** Actor kind, actor id, subject kind, subject id. */
  readonly identity: readonly [string, string, string, string]
  readonly sessionIds: readonly string[]
  /** When its next check is due, and when the client was last heard, in epoch ms. */
  readonly dueAt: number
  readonly heardAt: number
  readonly subscriptions: readonly { readonly sub: string; readonly topic: string; readonly params: Readonly<Record<string, string>> }[]
}

/** Resolves the caller through the application's request-context resolution. Rejects when the caller may not connect. */
export type LiveContextResolver = (signal: AbortSignal) => Promise<RequestContext>

/** The socket's events. No method throws or rejects. */
export interface LiveConnectionHandle {
  /** A message from the client. Resolves when it has been handled. */
  receive(data: unknown): Promise<void>
  /** The socket closed. */
  closed(): void
}

/** A caller who was admitted and has a place reserved, before the socket exists. Ends unused after the check time limit. */
export interface LiveAdmission {
  readonly context: RequestContext
  open(connection: LiveConnection): LiveConnectionHandle
  /** Gives the place back when the socket could not be opened. */
  release(): void
}

export interface LiveHubOptions {
  readonly bus: LiveBus
  readonly topics: readonly LiveTopic[]
  readonly limits?: Partial<LiveLimits>
  readonly timings?: Partial<LiveTimings>
  readonly telemetry?: TelemetryPort
  readonly metrics?: MetricsPort
  readonly clock?: TimerClock
  /** Spreads the checks. Default `Math.random`. */
  readonly random?: () => number
  /**
   * `timer` (default): the hub wakes itself while it has connections. `external`: the host calls `maintain()` on its own schedule,
   * at least once per `recheckMs`; for a host where a waiting timer costs something (a Durable Object cannot hibernate).
   */
  readonly maintenance?: "timer" | "external"
}

export interface LiveHub {
  readonly limits: LiveLimits
  readonly timings: LiveTimings
  /**
   * Resolves and admits a caller, before the socket is accepted. Rejects with the resolver's error, `UnauthorizedError` (anonymous
   * or expired), `RateLimitError` (too many connections of this caller) or `UnavailableError` (the process is full or closing).
   */
  admit(resolveContext: LiveContextResolver): Promise<LiveAdmission>
  /** Takes back a connection from its persisted state. It is checked again before it receives or sends anything. */
  restore(args: { readonly state: LiveConnectionState; readonly resolveContext: LiveContextResolver; readonly connection: LiveConnection }): LiveConnectionHandle
  /**
   * Ends the connections of a principal, a session or a scope, here at once and on every other process through the bus. Rejects when
   * the bus fails: this process is done, and the others end them at their next check.
   */
  revoke(target: LiveRevocation): Promise<void>
  /**
   * Closes idle connections and runs the checks that are due, or due within `aheadMs`, so that a host pays for one wake-up instead
   * of many. Only `maintenance: "external"` needs to call it.
   */
  maintain(aheadMs?: number): Promise<void>
  /** When `maintain` next has something to do, in epoch ms, or undefined without connections. */
  nextMaintenanceAt(): number | undefined
  readonly connectionCount: number
  /** Closes every connection and leaves no timer. Admits nobody afterwards. */
  close(): Promise<void>
}

/** Signals held for one connection. More than this are replaced by one `gap`. */
const RATE_WINDOW_MS = 10_000
const SWEEP_MS = 1_000
/** Checks are spread over the last fifth of the interval, so connections opened together are not checked together. */
const JITTER = 0.2

/** Errors that answer "no". Any other failure of a check is a check that did not answer. */
const DENIALS: ReadonlySet<string> = new Set(["FORBIDDEN", "UNAUTHORIZED", "CAPABILITY_REQUIRED", "NOT_FOUND", "VALIDATION_ERROR"])
const denied = (error: unknown): boolean => error instanceof FrameworkCoreError && DENIALS.has(error.code)
const codeOf = (error: unknown): string => (error instanceof FrameworkCoreError ? error.code : "UNKNOWN")

interface Subscription {
  readonly sub: string
  readonly target: ResolvedLiveTopic
  active: boolean
  /** Signals waiting to be sent, once each. */
  readonly held: Map<string, LiveServerFrame>
}

interface Entry {
  readonly resolve: LiveContextResolver
  connection: LiveConnection | undefined
  context: RequestContext | undefined
  scopeId: string
  identity: LiveConnectionState["identity"]
  sessionIds: readonly string[]
  /** Counted against the caller's own limit. */
  counted: boolean
  readonly subs: Map<string, Subscription>
  ended: LiveCloseReason | "client" | undefined
  /** False until a check passed in this process. */
  verified: boolean
  /** When the caller's authority lapses. */
  expiresAt: number
  dueAt: number
  checking: Promise<void> | undefined
  /** When a check that is still running or waiting has taken too long. */
  checkBy: number
  /** Revocations that arrived while the caller was being resolved: the answer may be older than they are. */
  missed: LiveRevocation[] | undefined
  lastInboundAt: number
  allowance: number
  allowanceAt: number
  heldCount: number
  gap: boolean
}

function identityOf(context: RequestContext): LiveConnectionState["identity"] {
  const { actor, subject } = context.identity
  return [actor.kind, actor.id, subject.kind, subject.id]
}

function sessionsOf(context: RequestContext): readonly string[] {
  const ids = [context.identity.actor, context.identity.subject].flatMap(({ authentication }) => authentication.kind === "authenticated" && authentication.sessionId !== undefined ? [authentication.sessionId] : [])
  return [...new Set(ids)]
}

/** The earliest end of the authority the context carries, its delegations included. */
function expiryOf(context: RequestContext): number {
  const { grant } = context.authority
  return Math.min(...[grant.expiresAt, ...grant.delegationChain.map((hop) => hop.expiresAt)].map((at) => (at === undefined ? Infinity : Date.parse(at))))
}

function hits(target: LiveRevocation, scopeId: string, identity: LiveConnectionState["identity"], sessionIds: readonly string[]): boolean {
  if (target.scopeId !== scopeId) return false
  if (target.principalId !== undefined) return identity[1] === target.principalId || identity[3] === target.principalId
  return target.sessionId === undefined || sessionIds.includes(target.sessionId)
}

/** Live connections of one process. See docs/spec/live.md. */
export function createLiveHub(options: LiveHubOptions): LiveHub {
  if (!options?.bus || typeof options.bus.subscribe !== "function") throw new ConfigurationError("Live hub refused: it has no bus. Fix: pass createInMemoryLiveBus() for one process, or the bus of your database or broker for several.")
  return new Hub(options)
}

class Hub implements LiveHub {
  readonly limits: LiveLimits
  readonly timings: LiveTimings
  private readonly bus: LiveBus
  private readonly topics: LiveTopicRegistry
  private readonly clock: TimerClock
  private readonly random: () => number
  private readonly telemetry: TelemetryPort | undefined
  private readonly metrics: MetricsPort | undefined
  private readonly external: boolean

  private readonly entries = new Set<Entry>()
  private readonly principals = new Map<string, number>()
  /** Active subscriptions by scope and topic. A scope id and a topic hold no line break, so the joined key is unambiguous. */
  private readonly index = new Map<string, Map<Subscription, Entry>>()
  private readonly dirty = new Set<Entry>()
  private sweepTimer: unknown
  private flushTimer: unknown
  private running = 0
  private readonly waiting: (() => void)[] = []
  private subscription: Promise<() => Promise<void>> | undefined
  private closing: Promise<void> | undefined
  private opened = 0

  constructor(options: LiveHubOptions) {
    this.bus = options.bus
    this.topics = new LiveTopicRegistry(options.topics)
    this.limits = settingsWithDefaults("Live limits", LIVE_LIMIT_RULES, options.limits) as LiveLimits
    this.timings = settingsWithDefaults("Live timings", LIVE_TIMING_RULES, options.timings) as LiveTimings
    this.clock = options.clock ?? systemClock
    this.random = options.random ?? Math.random
    this.telemetry = options.telemetry
    this.metrics = options.metrics
    this.external = options.maintenance === "external"
  }

  get connectionCount(): number { return this.opened }

  async admit(resolveContext: LiveContextResolver): Promise<LiveAdmission> {
    if (this.closing) throw new UnavailableError("The live hub is closing")
    if (this.entries.size >= this.limits.maxConnections) {
      this.event("live.connection.refused", "warn", { reason: "process_limit" })
      throw new UnavailableError("The live connection limit of this process is reached")
    }
    const now = this.now()
    const entry = this.createEntry(resolveContext, now)
    // Reserved before anything is awaited, so callers that arrive together cannot pass the limit together.
    this.track(entry)
    try {
      // Before the caller is resolved, so a revocation from then on is seen.
      await this.listen()
      const context = await this.resolveCaller(entry)
      entry.verified = true
      const count = this.principals.get(this.principalKey(entry))!
      if (count > this.limits.maxConnectionsPerPrincipal) {
        this.event("live.connection.refused", "warn", { reason: "principal_limit" })
        throw new RateLimitError(RATE_WINDOW_MS)
      }
      entry.checkBy = this.now() + this.timings.checkTimeoutMs
      return Object.freeze({
        context,
        open: (connection: LiveConnection) => this.open(entry, connection),
        release: () => { if (!entry.connection) this.end(entry, "client") },
      })
    } catch (error) {
      this.end(entry, "client")
      throw error
    }
  }

  restore(args: { readonly state: LiveConnectionState; readonly resolveContext: LiveContextResolver; readonly connection: LiveConnection }): LiveConnectionHandle {
    const { state, connection } = args
    const now = this.now()
    const entry = this.createEntry(args.resolveContext, now)
    entry.scopeId = state.scopeId
    entry.identity = state.identity
    entry.sessionIds = state.sessionIds
    entry.dueAt = Math.min(state.dueAt, now + this.timings.recheckMs)
    entry.lastInboundAt = state.heardAt
    entry.connection = connection
    this.opened++
    recordMetric(this.metrics, METRIC_NAMES.liveConnections, this.opened, {})
    this.track(entry)
    this.count(entry)
    if (this.closing) this.end(entry, "shutdown")
    for (const { sub, topic, params } of entry.ended ? [] : state.subscriptions) {
      const target = this.topics.resolve(topic, params)
      // The application no longer declares it.
      if (!target) { this.send(entry, { type: "ended", sub }); continue }
      const subscription: Subscription = { sub, target, active: false, held: new Map() }
      entry.subs.set(sub, subscription)
      this.activate(entry, subscription)
    }
    if (!entry.ended) void this.listen().catch(() => this.end(entry, "checkFailed"))
    return this.handle(entry)
  }

  async revoke(target: LiveRevocation): Promise<void> {
    let local = true
    // The message is made, and so the target validated, before anything is ended.
    const sent = revokeLiveConnections({ publish: (scopeId, messages) => {
      this.apply(target)
      local = false
      return this.bus.publish(scopeId, messages)
    } }, target)
    try { await sent } catch (error) {
      if (!local) this.event("live.revoke.failed", "error", { errorCode: codeOf(error) })
      throw error
    }
  }

  nextMaintenanceAt(): number | undefined {
    if (this.entries.size === 0) return undefined
    let next = Infinity
    for (const entry of this.entries) next = Math.min(next, entry.checkBy, ...(entry.connection ? [entry.dueAt, entry.expiresAt, this.heardAt(entry) + this.limits.idleMs] : []))
    return next
  }

  async maintain(aheadMs = 0): Promise<void> {
    const now = this.now()
    const checks: Promise<void>[] = []
    for (const entry of [...this.entries]) {
      if (!entry.connection) {
        // Admitted, and the socket never came. While the caller is still being resolved, that has its own time limit.
        if (now >= entry.checkBy) this.end(entry, "client")
        continue
      }
      if (now - this.heardAt(entry) >= this.limits.idleMs) { this.end(entry, "idle"); continue }
      if (entry.checking) { if (now >= entry.checkBy) this.end(entry, "checkFailed"); continue }
      if (now + aheadMs >= entry.dueAt || now >= entry.expiresAt) checks.push(this.check(entry))
    }
    await Promise.all(checks)
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      const subscription = this.subscription
      for (const entry of [...this.entries]) this.end(entry, "shutdown")
      if (!subscription) return
      const stopped = subscription.then((stop) => stop())
      try { await waitForBestEffort(stopped) } catch (error) { this.event("live.bus.unsubscribe_failed", "warn", { errorCode: codeOf(error) }) }
    })()
  }

  // Connections

  private createEntry(resolve: LiveContextResolver, now: number): Entry {
    return {
      resolve, connection: undefined, context: undefined, scopeId: "", identity: ["", "", "", ""], sessionIds: [], counted: false, subs: new Map(),
      ended: undefined, verified: false, expiresAt: Infinity, dueAt: Infinity, checking: undefined, checkBy: Infinity, missed: undefined,
      lastInboundAt: now, allowance: this.limits.maxInboundMessagesPer10s, allowanceAt: now, heldCount: 0, gap: false,
    }
  }

  private track(entry: Entry): void {
    this.entries.add(entry)
    this.scheduleSweep()
  }

  private principalKey(entry: Entry): string { return JSON.stringify([entry.scopeId, entry.identity]) }

  private count(entry: Entry): void {
    const key = this.principalKey(entry)
    entry.counted = true
    this.principals.set(key, (this.principals.get(key) ?? 0) + 1)
  }

  private open(entry: Entry, connection: LiveConnection): LiveConnectionHandle {
    if (entry.connection) throw new ConfigurationError("Live admission refused: it was already used for a connection. Fix: admit once per socket.")
    if (entry.ended) {
      const reason = entry.ended === "client" ? "accessEnded" : entry.ended
      this.closeSocket(connection, reason)
      return this.handle(entry)
    }
    entry.connection = connection
    this.opened++
    recordMetric(this.metrics, METRIC_NAMES.liveConnections, this.opened, {})
    this.event("live.connection.opened", "debug", {})
    entry.checkBy = Infinity
    entry.lastInboundAt = entry.allowanceAt = this.now()
    // A connection that could not be restored would stay open without ever being checked again.
    if (this.persist(entry)) this.send(entry, { type: "ready", idleMs: this.limits.idleMs })
    else this.end(entry, "checkFailed")
    return this.handle(entry)
  }

  private handle(entry: Entry): LiveConnectionHandle {
    return Object.freeze({
      receive: (data: unknown) => this.receive(entry, data),
      closed: () => this.end(entry, "client"),
    })
  }

  /** Ends a connection once. From here nothing is sent on it: a signal still held is dropped with it. */
  private end(entry: Entry, reason: LiveCloseReason | "client"): void {
    if (entry.ended) return
    entry.ended = reason
    this.entries.delete(entry)
    this.dirty.delete(entry)
    for (const subscription of entry.subs.values()) this.deactivate(entry, subscription)
    entry.subs.clear()
    if (entry.counted) {
      const key = this.principalKey(entry)
      const left = this.principals.get(key)! - 1
      if (left > 0) this.principals.set(key, left)
      else this.principals.delete(key)
    }
    if (entry.connection) {
      this.opened--
      recordMetric(this.metrics, METRIC_NAMES.liveConnections, this.opened, {})
      recordMetric(this.metrics, METRIC_NAMES.liveConnectionsClosed, 1, { "xonava.outcome": reason })
      this.event("live.connection.closed", reason === "checkFailed" || reason === "slowClient" ? "warn" : "debug", { reason })
      if (reason !== "client") this.closeSocket(entry.connection, reason)
    }
    if (this.entries.size === 0) this.sweepTimer = this.cancel(this.sweepTimer)
    if (this.dirty.size === 0) this.flushTimer = this.cancel(this.flushTimer)
  }

  private closeSocket(connection: LiveConnection, reason: LiveCloseReason): void {
    try { connection.close(LIVE_CLOSE_CODES[reason], reason) } catch { /* the socket is already gone */ }
  }

  private heardAt(entry: Entry): number {
    return Math.max(entry.lastInboundAt, entry.connection?.lastActivityAt?.() ?? 0)
  }

  /** False when the connection has ended, also when sending is what ended it. */
  private send(entry: Entry, frame: LiveServerFrame): boolean {
    const connection = entry.connection
    if (entry.ended || !connection) return false
    if ((connection.bufferedAmount?.() ?? 0) > this.limits.maxOutboundBytes) {
      this.end(entry, "slowClient")
      return false
    }
    try {
      connection.send(encodeLiveServerFrame(frame))
      return true
    } catch {
      this.end(entry, "slowClient")
      return false
    }
  }

  private persist(entry: Entry): boolean {
    if (!entry.connection?.persist) return true
    const subscriptions = [...entry.subs.values()].filter(({ active }) => active).map(({ sub, target }) => ({ sub, topic: target.topic.name, params: target.params }))
    try {
      entry.connection.persist({ scopeId: entry.scopeId, identity: entry.identity, sessionIds: entry.sessionIds, dueAt: entry.dueAt, heardAt: this.heardAt(entry), subscriptions })
      return true
    } catch { return false }
  }

  // Messages from the client

  private async receive(entry: Entry, data: unknown): Promise<void> {
    if (entry.ended) return
    const now = this.now()
    entry.lastInboundAt = now
    const { maxInboundMessagesPer10s, maxInboundBytes } = this.limits
    entry.allowance = Math.min(maxInboundMessagesPer10s, entry.allowance + Math.max(0, now - entry.allowanceAt) * maxInboundMessagesPer10s / RATE_WINDOW_MS)
    entry.allowanceAt = now
    if (entry.allowance < 1) return this.end(entry, "rateExceeded")
    entry.allowance--
    if (typeof data !== "string") return this.end(entry, "protocolError")
    if (data.length > maxInboundBytes || new TextEncoder().encode(data).length > maxInboundBytes) return this.end(entry, "messageTooLarge")
    const frame = parseLiveClientFrame(data)
    if (!frame) return this.end(entry, "protocolError")
    if (!this.current(entry)) await this.check(entry)
    if (frame.type === "ping") return void this.send(entry, { type: "pong" })
    if (frame.type === "unsubscribe") return this.endSubscription(entry, frame.sub)
    await this.subscribe(entry, frame.sub, frame.topic, frame.params)
  }

  private async subscribe(entry: Entry, sub: string, name: string, params: Readonly<Record<string, unknown>>): Promise<void> {
    if (entry.ended) return
    if (entry.subs.has(sub)) return this.end(entry, "protocolError")
    if (entry.subs.size >= this.limits.maxSubscriptionsPerConnection) return this.refuse(entry, sub, name, "limit")
    const target = this.topics.resolve(name, params)
    if (!target) return this.refuse(entry, sub, name, "denied")
    const subscription: Subscription = { sub, target, active: false, held: new Map() }
    // Held from here, so it counts against the limit and can be ended while the answer is awaited.
    entry.subs.set(sub, subscription)
    let admitted: boolean
    try {
      admitted = await this.limited((signal) => this.authorize(entry.context!, target, signal))
    } catch (error) {
      this.checkFailed("subscribe", error)
      return this.end(entry, "checkFailed")
    }
    if (entry.ended || entry.subs.get(sub) !== subscription) return
    if (!admitted) {
      entry.subs.delete(sub)
      return this.refuse(entry, sub, name, "denied")
    }
    this.activate(entry, subscription)
    if (!this.persist(entry)) {
      this.deactivate(entry, subscription)
      entry.subs.delete(sub)
      return this.refuse(entry, sub, name, "limit")
    }
    this.send(entry, { type: "subscribed", sub })
  }

  private refuse(entry: Entry, sub: string, name: string, reason: "denied" | "limit"): void {
    this.event("live.subscription.refused", "info", { topic: this.topics.label(name), reason })
    this.send(entry, { type: "refused", sub, reason })
  }

  private endSubscription(entry: Entry, sub: string): void {
    const subscription = entry.subs.get(sub)
    if (!subscription) return
    this.deactivate(entry, subscription)
    entry.subs.delete(sub)
    this.persist(entry)
    this.send(entry, { type: "ended", sub })
  }

  private indexKey(entry: Entry, subscription: Subscription): string { return `${entry.scopeId}\n${subscription.target.key}` }

  private activate(entry: Entry, subscription: Subscription): void {
    const key = this.indexKey(entry, subscription)
    let subscribers = this.index.get(key)
    if (!subscribers) this.index.set(key, subscribers = new Map())
    subscribers.set(subscription, entry)
    subscription.active = true
  }

  private deactivate(entry: Entry, subscription: Subscription): void {
    entry.heldCount -= subscription.held.size
    subscription.held.clear()
    if (!subscription.active) return
    subscription.active = false
    const key = this.indexKey(entry, subscription)
    const subscribers = this.index.get(key)!
    subscribers.delete(subscription)
    if (subscribers.size === 0) this.index.delete(key)
  }

  // Access

  /** Whether what was last checked still holds. If not, nothing is sent until the next check has passed. */
  private current(entry: Entry): boolean { return entry.verified && this.now() < entry.expiresAt }

  private async authorize(context: RequestContext, target: ResolvedLiveTopic, signal: AbortSignal): Promise<boolean> {
    try {
      return (await target.topic.authorize(context, target.params, { signal })) === true
    } catch (error) {
      if (denied(error)) return false
      throw error
    }
  }

  /** Resolves the caller and keeps who it is. Throws for a caller who may not have a connection. */
  private async resolveCaller(entry: Entry, signal?: AbortSignal): Promise<RequestContext> {
    const missed: LiveRevocation[] = entry.missed = []
    try {
      const context = signal ? await entry.resolve(signal) : await this.limited(entry.resolve)
      const now = this.now()
      if (context.identity.actor.kind === "anonymous") throw new UnauthorizedError()
      if (context.scopeId !== encodeExecutionScopeId(context.scope)) throw new ConfigurationError("Live context refused: its scope id does not match its scope. Fix: resolve it with the framework's request-context resolution.")
      const expiresAt = expiryOf(context)
      // Also true for an expiry that is not a date.
      if (!(now < expiresAt)) throw new UnauthorizedError()
      const identity = identityOf(context)
      const sessionIds = sessionsOf(context)
      if (missed.some((target) => hits(target, context.scopeId, identity, sessionIds))) throw new UnauthorizedError()
      if (!entry.counted) {
        // Ended while the caller was being resolved: there is no place to count.
        if (entry.ended) throw new UnavailableError("The live connection ended while it was being opened")
        entry.scopeId = context.scopeId
        entry.identity = identity
        this.count(entry)
      } else if (context.scopeId !== entry.scopeId || JSON.stringify(identity) !== JSON.stringify(entry.identity)) throw new ForbiddenError("The live connection belongs to another caller")
      entry.sessionIds = sessionIds
      entry.context = context
      entry.expiresAt = expiresAt
      entry.dueAt = now + this.timings.recheckMs * (1 - JITTER * this.random())
      return context
    } finally {
      entry.missed = undefined
    }
  }

  /** Checks one connection again: who the caller is now, and every subscription. Never rejects. */
  private check(entry: Entry): Promise<void> {
    return entry.checking ??= this.runCheck(entry).finally(() => { entry.checking = undefined })
  }

  private async runCheck(entry: Entry): Promise<void> {
    // Waiting for a turn counts too: a queue of slow checks must not keep a lost permission in use.
    entry.checkBy = this.now() + Math.max(this.timings.recheckMs, this.timings.checkTimeoutMs)
    await this.turn()
    try {
      if (entry.ended) return
      // Restored, or the authority lapsed: nothing is sent until every subscription has been checked, not only the caller.
      if (!this.current(entry)) entry.verified = false
      await this.limited(async (signal) => {
        const context = await this.resolveCaller(entry, signal)
        for (const subscription of [...entry.subs.values()]) {
          if (!subscription.active || signal.aborted) continue
          const admitted = await this.authorize(context, subscription.target, signal)
          if (!admitted && entry.subs.get(subscription.sub) === subscription) this.endSubscription(entry, subscription.sub)
        }
      })
      if (entry.ended) return
      entry.verified = true
      entry.checkBy = Infinity
      this.persist(entry)
      this.flushEntry(entry)
    } catch (error) {
      if (entry.ended) return
      if (!denied(error)) this.checkFailed("recheck", error)
      this.end(entry, denied(error) ? "accessEnded" : "checkFailed")
    } finally {
      // The turn goes straight to the next in line, so nobody can take it in between.
      const next = this.waiting.shift()
      if (next) next()
      else this.running--
    }
  }

  private async turn(): Promise<void> {
    if (this.running < this.timings.checkConcurrency) this.running++
    else await new Promise<void>((resolve) => { this.waiting.push(resolve) })
  }

  /** Runs one check under the time limit. Late results are dropped. */
  private async limited<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    let timer: unknown
    const limit = new Promise<never>((_resolve, reject) => {
      timer = this.clock.setTimeout(() => {
        const error = new TimeoutError("The live access check did not finish in time")
        controller.abort(error)
        reject(error)
      }, this.timings.checkTimeoutMs)
    })
    try { return await Promise.race([work(controller.signal), limit]) } finally { this.clock.clearTimeout(timer) }
  }

  private apply(target: LiveRevocation): void {
    for (const entry of [...this.entries]) {
      if (hits(target, entry.scopeId, entry.identity, entry.sessionIds)) this.end(entry, "accessEnded")
      else entry.missed?.push(target)
    }
  }

  // Signals

  private listen(): Promise<unknown> { return this.subscription ??= this.startListening() }

  private async startListening(): Promise<() => Promise<void>> {
    const subscribing = new Promise<() => Promise<void>>((resolve) => { resolve(this.bus.subscribe((scopeId, messages) => this.deliver(scopeId, messages))) })
    try { return await waitForBestEffort(subscribing) } catch (error) {
      // The next connection tries again. A bus that answers after it was given up is told to stop.
      this.subscription = undefined
      void subscribing.then((stop) => stop()).catch(() => undefined)
      this.event("live.bus.subscribe_failed", "error", { errorCode: codeOf(error) })
      throw new UnavailableError("The live bus is not available", error)
    }
  }

  private deliver(scopeId: string, messages: readonly LiveMessage[]): void {
    if (this.closing) return
    for (const message of messages) {
      const control = readLiveControl(scopeId, message)
      if (control?.kind === "gap") {
        this.event("live.bus.gap", "warn", {})
        for (const entry of this.entries) {
          if (!entry.connection) continue
          this.holdGap(entry)
          // A revocation may be among what was lost.
          entry.dueAt = this.now()
        }
      } else if (control) this.apply(control.target)
      else for (const [subscription, entry] of this.index.get(`${scopeId}\n${message.topic}`) ?? []) this.hold(entry, subscription, message)
    }
    if (this.dirty.size === 0) return
    if (this.timings.coalesceMs === 0) this.flush()
    else this.flushTimer ??= this.clock.setTimeout(() => this.flush(), this.timings.coalesceMs)
  }

  private hold(entry: Entry, subscription: Subscription, message: LiveMessage): void {
    this.dirty.add(entry)
    const key = `${message.kind}\n${message.id ?? ""}`
    // A gap already tells the client to read everything.
    if (entry.gap || subscription.held.has(key)) return
    if (entry.heldCount >= this.limits.maxHeldSignals) return this.holdGap(entry)
    subscription.held.set(key, { type: "signal", sub: subscription.sub, kind: message.kind, ...(message.id === undefined ? {} : { id: message.id }) })
    entry.heldCount++
  }

  private holdGap(entry: Entry): void {
    entry.gap = true
    for (const { held } of entry.subs.values()) held.clear()
    entry.heldCount = 0
    this.dirty.add(entry)
  }

  private flush(): void {
    this.flushTimer = this.cancel(this.flushTimer)
    const entries = [...this.dirty]
    this.dirty.clear()
    for (const entry of entries) this.flushEntry(entry)
  }

  private flushEntry(entry: Entry): void {
    if (!entry.gap && entry.heldCount === 0) return
    // What is held waits for the check, which sends it or ends the connection.
    if (!this.current(entry)) return void this.check(entry)
    if (entry.gap) {
      entry.gap = false
      this.send(entry, { type: "gap" })
      return
    }
    entry.heldCount = 0
    for (const subscription of [...entry.subs.values()]) {
      const frames = [...subscription.held.values()]
      subscription.held.clear()
      for (const frame of frames) {
        if (!this.send(entry, frame)) return
        recordMetric(this.metrics, METRIC_NAMES.liveSignals, 1, {})
      }
    }
  }

  // Time and telemetry

  private now(): number { return this.clock.now().getTime() }

  private scheduleSweep(): void {
    if (this.external || this.sweepTimer !== undefined) return
    this.sweepTimer = this.clock.setTimeout(() => {
      this.sweepTimer = undefined
      void this.maintain()
      if (this.entries.size > 0) this.scheduleSweep()
    }, SWEEP_MS)
  }

  private cancel(timer: unknown): undefined {
    if (timer !== undefined) this.clock.clearTimeout(timer)
    return undefined
  }

  private checkFailed(stage: "subscribe" | "recheck", error: unknown): void {
    this.event("live.check.failed", "error", { stage, errorCode: codeOf(error) })
  }

  private event(name: string, severity: TelemetrySeverity, attributes: Readonly<Record<string, TelemetryAttributeValue>>): void {
    emitTelemetry(this.telemetry, { name, severity, timestamp: this.clock.now(), attributes })
  }
}
