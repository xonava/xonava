// Runs in a browser: it may import only files that import nothing of a server (importGraph.test.ts proves it).
import { ConfigurationError } from "../domain/errors"
import { resolveNumberSetting, settingsWithDefaults, type SettingRules } from "../domain/settings"
import { systemClock, type TimerClock } from "../kernel/clock"
import { LIVE_CLOSE_CODES, LIVE_PROTOCOL, type LiveClientFrame, type LiveServerFrame } from "../live/liveProtocol"

/**
 * The part of a WebSocket the client uses. The browser's, Node's and the one of `ws` all have it. Their event types differ, so a
 * handler is typed by what it may be assigned; the client reads only `data` and `code`.
 */
export interface LiveClientSocket {
  onmessage: ((event: never) => void) | null
  onclose: ((event: never) => void) | null
  onerror: ((event: never) => void) | null
  send(text: string): void
  close(code?: number): void
}
export type LiveClientSocketConstructor = new (url: string, protocols: string) => LiveClientSocket

/** A topic and its parameters, as the server declares them. */
export interface LiveTarget {
  readonly topic: string
  readonly params: Readonly<Record<string, string>>
}

/**
 * Why to read again. `subscribed`: the first one, sent once signals are delivered. `changed`: something changed. `gap`: signals may
 * have been missed, after a new connection or because the server says so. `kind` and `id` are present when one signal caused it.
 */
export interface LiveChange {
  readonly reason: "subscribed" | "changed" | "gap"
  readonly kind?: string
  readonly id?: string
}

/** A topic that is no longer watched. `denied` and `limit` are refusals; `ended`: the access to it ended. It is not tried again. */
export interface LiveSubscriptionEnd {
  readonly reason: "denied" | "limit" | "ended"
  readonly target: LiveTarget
}

export interface LiveSubscribeOptions {
  /** Other topics whose changes also call `onChange`: the entities a list includes, for example. */
  readonly also?: readonly LiveTarget[]
  /** The least time between two calls of `onChange`. Changes in between are reported by one call at its end. Default: the client's. */
  readonly minIntervalMs?: number
  /** Called for each topic that is refused or ended. When it is the first topic, not one of `also`, the subscription is over. */
  readonly onEnd?: (end: LiveSubscriptionEnd) => void
}

/** Why the client stopped by itself. `accessEnded`: sign in, then `resume()`. `protocolError`: a defect of the client or its version. */
export type LiveClientStop = "accessEnded" | "protocolError"

export interface LiveClientOptions {
  /** `wss://…` or `ws://…`, without a query string or credentials: the server refuses both. */
  readonly url: string
  /** Default: `globalThis.WebSocket`. */
  readonly WebSocket?: LiveClientSocketConstructor
  readonly clock?: TimerClock
  /** From 0 to below 1. Default `Math.random`. */
  readonly random?: () => number
  /** The wait before attempt n is random between 0 and `baseDelayMs * 2^n`, at most `maxDelayMs`. */
  readonly baseDelayMs?: number
  /** The longest wait before the client connects again. */
  readonly maxDelayMs?: number
  /** How long a connection may take until the server is ready. Default 15000. */
  readonly connectTimeoutMs?: number
  /** Every client gets a gap at once, so each reports it after a random time up to this. Default 1000. */
  readonly gapSpreadMs?: number
  /** The default of `minIntervalMs` in `subscribe`. Default 0: every signal is reported. */
  readonly minIntervalMs?: number
  /** Called when the client stopped and does not connect again by itself. */
  readonly onStop?: (reason: LiveClientStop) => void
  /** An error thrown by one of your callbacks. Default: the global `reportError`, where there is one. */
  readonly onError?: (error: unknown) => void
}

export type LiveClientState = "idle" | "connecting" | "open" | "waiting" | "stopped" | "closed"

export interface LiveClient {
  readonly state: LiveClientState
  /**
   * Watches a topic and returns the function that stops it. The same topic and parameters share one subscription. `onChange` is
   * always called once when the subscription is confirmed: do the first read there, not before, so that no change is missed.
   */
  subscribe(topic: string, params: Readonly<Record<string, string>>, onChange: (change: LiveChange) => void, options?: LiveSubscribeOptions): () => void
  /** Connects again after a stop, for example after the user signed in. The subscriptions are still there. */
  resume(): void
  /** Ends the connection, every timer and every subscription. Nothing is called afterwards. */
  close(): void
}

/** A connection that lasted this long was a good one: the next wait starts small again. */
const STABLE_MS = 10_000
const MAX_TIMER_MS = 2_147_483_647

type LiveClientTimings = Required<Pick<LiveClientOptions, "baseDelayMs" | "maxDelayMs" | "connectTimeoutMs" | "gapSpreadMs" | "minIntervalMs">>
const LIVE_CLIENT_RULES: SettingRules<LiveClientTimings> = Object.freeze({
  baseDelayMs: { default: 1_000, min: 1, max: MAX_TIMER_MS }, maxDelayMs: { default: 30_000, min: 1, max: MAX_TIMER_MS },
  connectTimeoutMs: { default: 15_000, min: 1, max: MAX_TIMER_MS }, gapSpreadMs: { default: 1_000, min: 0, max: MAX_TIMER_MS },
  minIntervalMs: { default: 0, min: 0, max: MAX_TIMER_MS },
})

interface Watch {
  readonly listener: Listener
  readonly target: LiveTarget
  readonly primary: boolean
  confirmed: boolean
}

interface Shared {
  readonly key: string
  readonly target: LiveTarget
  /** The id on the wire: a new one on every connection, so a late frame never belongs to a newer subscription. */
  sub: string | undefined
  confirmed: boolean
  readonly watches: Set<Watch>
}

interface Listener {
  readonly onChange: (change: LiveChange) => void
  readonly onEnd: ((end: LiveSubscriptionEnd) => void) | undefined
  readonly minIntervalMs: number
  readonly watches: Map<Shared, Watch>
  active: boolean
  /** Whether `subscribed` was reported. Signals before it are covered by the read it causes. */
  started: boolean
  pending: LiveChange | undefined
  timer: unknown
  timerAt: number
  lastCallAt: number
}

function keyOf({ topic, params }: LiveTarget): string {
  return JSON.stringify([topic, ...Object.keys(params).sort().map((name) => [name, params[name]])])
}

/** One report for two reasons to read again. What is not the same in both is left out. */
function merge(first: LiveChange, second: LiveChange): LiveChange {
  if (first.reason === "changed" && second.reason === "changed") {
    return {
      reason: "changed",
      ...(first.kind !== undefined && first.kind === second.kind ? { kind: first.kind } : {}),
      ...(first.id !== undefined && first.id === second.id ? { id: first.id } : {}),
    }
  }
  return { reason: first.reason === "subscribed" || second.reason === "subscribed" ? "subscribed" : "gap" }
}

function checkedUrl(value: string): string {
  let url: URL | undefined
  try { url = new URL(value) } catch { /* refused below */ }
  if (!url || (url.protocol !== "ws:" && url.protocol !== "wss:") || value.includes("?") || value.includes("#") || url.username !== "" || url.password !== "") {
    throw new ConfigurationError("Live client refused: the url must be an absolute ws:// or wss:// address without a query string, a fragment or credentials, because the server refuses them. Fix: pass for example wss://api.example.com/live, and let a cookie identify the user.")
  }
  return url.href
}

function parseServerFrame(data: unknown): LiveServerFrame | undefined {
  if (typeof data !== "string") return undefined
  try {
    const frame = JSON.parse(data) as LiveServerFrame | null
    return typeof frame === "object" && frame !== null && typeof frame.type === "string" ? frame : undefined
  } catch { return undefined }
}

/**
 * A client of the live endpoint. It keeps one connection while there are subscriptions, connects again with a growing random wait,
 * subscribes again, and tells the application when to read. It never reads anything itself. See docs/guides/live-updates.md.
 */
export function createLiveClient(options: LiveClientOptions): LiveClient {
  return new Client(options)
}

class Client implements LiveClient {
  state: LiveClientState = "idle"
  private readonly url: string
  private readonly Socket: LiveClientSocketConstructor
  private readonly clock: TimerClock
  private readonly random: () => number
  private readonly timings: LiveClientTimings

  private readonly shared = new Map<string, Shared>()
  private readonly bySub = new Map<string, Shared>()
  private readonly listeners = new Set<Listener>()
  private socket: LiveClientSocket | undefined
  private nextSub = 0
  private attempt = 0
  private readyAt = 0
  /** False when nothing was received since the last ping. */
  private heard = true
  /** At most one of: the time limit of connecting, the wait before the next attempt, the next ping. */
  private timer: unknown

  constructor(private readonly options: LiveClientOptions) {
    this.url = checkedUrl(options.url)
    const Socket = options.WebSocket ?? (globalThis as { WebSocket?: unknown }).WebSocket as LiveClientSocketConstructor | undefined
    if (typeof Socket !== "function") throw new ConfigurationError("Live client refused: this runtime has no WebSocket. Fix: pass one, for example the class that the ws package exports.")
    this.Socket = Socket
    this.clock = options.clock ?? systemClock
    this.random = options.random ?? Math.random
    const { baseDelayMs, maxDelayMs, connectTimeoutMs, gapSpreadMs, minIntervalMs } = options
    this.timings = settingsWithDefaults("Live client", LIVE_CLIENT_RULES, { baseDelayMs, maxDelayMs, connectTimeoutMs, gapSpreadMs, minIntervalMs }) as LiveClientTimings
  }

  subscribe(topic: string, params: Readonly<Record<string, string>>, onChange: (change: LiveChange) => void, options: LiveSubscribeOptions = {}): () => void {
    if (this.state === "closed") throw new ConfigurationError("Live subscription refused: the client is closed. Fix: create a new client.")
    if (typeof onChange !== "function") throw new ConfigurationError("Live subscription refused: it has no onChange, so no change could be reported. Fix: pass the function that reads again.")
    const listener: Listener = {
      onChange, onEnd: options.onEnd, minIntervalMs: resolveNumberSetting("Live subscription minIntervalMs", { default: this.timings.minIntervalMs, min: 0, max: MAX_TIMER_MS }, options.minIntervalMs),
      watches: new Map(), active: true, started: false, pending: undefined, timer: undefined, timerAt: 0, lastCallAt: -Infinity,
    }
    this.listeners.add(listener)
    this.watch(listener, { topic, params: { ...params } }, true)
    for (const target of options.also ?? []) this.watch(listener, { topic: target.topic, params: { ...target.params } }, false)
    this.confirm(listener)
    if (this.state === "idle") this.connect()
    return () => { this.remove(listener) }
  }

  resume(): void {
    if (this.state !== "stopped") return
    this.attempt = 0
    this.state = "idle"
    if (this.shared.size > 0) this.connect()
  }

  close(): void {
    this.state = "closed"
    this.dropSocket()
    for (const listener of this.listeners) this.silence(listener)
    this.listeners.clear()
    this.shared.clear()
  }

  // ---- Subscriptions

  private watch(listener: Listener, target: LiveTarget, primary: boolean): void {
    const key = keyOf(target)
    let shared = this.shared.get(key)
    if (!shared) {
      shared = { key, target, sub: undefined, confirmed: false, watches: new Set() }
      this.shared.set(key, shared)
      if (this.state === "open") this.open(shared)
    }
    // The same topic twice in one subscription is one watch, and the first one given counts.
    if (listener.watches.has(shared)) return
    const watch = { listener, target, primary, confirmed: shared.confirmed }
    listener.watches.set(shared, watch)
    shared.watches.add(watch)
  }

  private open(shared: Shared): void {
    shared.sub = `s${this.nextSub++}`
    this.bySub.set(shared.sub, shared)
    this.send({ type: "subscribe", sub: shared.sub, topic: shared.target.topic, params: shared.target.params })
  }

  private remove(listener: Listener): void {
    if (!listener.active) return
    this.silence(listener)
    this.listeners.delete(listener)
    for (const [shared, watch] of listener.watches) {
      shared.watches.delete(watch)
      if (shared.watches.size > 0) continue
      this.shared.delete(shared.key)
      if (shared.sub !== undefined) {
        this.bySub.delete(shared.sub)
        this.send({ type: "unsubscribe", sub: shared.sub })
      }
    }
  }

  private silence(listener: Listener): void {
    listener.active = false
    this.clock.clearTimeout(listener.timer)
  }

  /** The server refused or ended a topic. Nobody asks for it again until the application does. */
  private end(shared: Shared, reason: LiveSubscriptionEnd["reason"]): void {
    this.shared.delete(shared.key)
    this.bySub.delete(shared.sub!)
    // Not on the wire any more, so removing its last listener sends nothing.
    shared.sub = undefined
    for (const watch of [...shared.watches]) {
      const { listener } = watch
      if (!listener.active) continue
      listener.watches.delete(shared)
      if (watch.primary) this.remove(listener)
      this.call(() => listener.onEnd?.({ reason, target: watch.target }))
      // The first report may have waited only for this topic.
      this.confirm(listener)
    }
  }

  // ---- Reports

  /** Reports `subscribed` once every topic of the listener is confirmed. */
  private confirm(listener: Listener): void {
    if (!listener.active || listener.started || [...listener.watches.values()].some((watch) => !watch.confirmed)) return
    listener.started = true
    this.report(listener, { reason: "subscribed" })
  }

  /** Never calls the application at once: a report always comes from a timer, so not from within `subscribe`. */
  private report(listener: Listener, change: LiveChange, waitMs = 0): void {
    if (!listener.active || !listener.started) return
    listener.pending = listener.pending ? merge(listener.pending, change) : change
    const now = this.clock.now().getTime()
    const at = Math.max(now + waitMs, listener.lastCallAt + listener.minIntervalMs)
    if (listener.timer !== undefined) {
      if (listener.timerAt <= at) return
      this.clock.clearTimeout(listener.timer)
    }
    listener.timerAt = at
    listener.timer = this.clock.setTimeout(() => {
      listener.timer = undefined
      listener.lastCallAt = this.clock.now().getTime()
      const pending = listener.pending!
      listener.pending = undefined
      this.call(() => listener.onChange(pending))
    }, at - now)
  }

  private call(callback: () => unknown): void {
    const failed = (error: unknown): void => {
      const report = this.options.onError ?? (globalThis as { reportError?: (error: unknown) => void }).reportError
      try { report?.(error) } catch { /* the last resort failed too */ }
    }
    try {
      const result = callback()
      // An async onChange is accepted by the type; its rejection must not become an unhandled one.
      if (result instanceof Promise) result.catch(failed)
    } catch (error) { failed(error) }
  }

  // ---- The connection

  private connect(): void {
    this.state = "connecting"
    let socket: LiveClientSocket
    try { socket = new this.Socket(this.url, LIVE_PROTOCOL) } catch { this.lost(); return }
    this.socket = socket
    socket.onmessage = ({ data }: { readonly data: unknown }) => { this.receive(data) }
    socket.onclose = ({ code }: { readonly code: number }) => { this.lost(code) }
    // A close always follows an error.
    socket.onerror = () => undefined
    this.after(this.timings.connectTimeoutMs, () => { this.lost() })
  }

  private after(ms: number, run: () => void): void {
    this.clock.clearTimeout(this.timer)
    this.timer = this.clock.setTimeout(run, ms)
  }

  /** Lets go of the socket: nothing it does later is heard. */
  private dropSocket(): void {
    this.clock.clearTimeout(this.timer)
    const { socket } = this
    this.socket = undefined
    this.bySub.clear()
    for (const shared of this.shared.values()) {
      shared.sub = undefined
      shared.confirmed = false
    }
    if (!socket) return
    socket.onmessage = null
    socket.onclose = null
    // Kept: closing a socket that is still connecting reports an error, and one without a listener ends a Node process.
    try { socket.close() } catch { /* already closed */ }
  }

  private lost(code?: number): void {
    const wasStable = this.state === "open" && this.clock.now().getTime() - this.readyAt >= STABLE_MS
    this.dropSocket()
    const reason = code === LIVE_CLOSE_CODES.accessEnded ? "accessEnded" : code === LIVE_CLOSE_CODES.protocolError ? "protocolError" : undefined
    if (reason) {
      this.state = "stopped"
      this.call(() => this.options.onStop?.(reason))
      return
    }
    if (this.shared.size === 0) {
      this.state = "idle"
      return
    }
    if (wasStable) this.attempt = 0
    const limit = Math.min(this.timings.maxDelayMs, this.timings.baseDelayMs * 2 ** this.attempt)
    // More attempts than this change nothing: the wait has long been the longest one.
    this.attempt = Math.min(this.attempt + 1, 31)
    this.state = "waiting"
    this.after(this.random() * limit, () => {
      if (this.shared.size > 0) this.connect()
      else this.state = "idle"
    })
  }

  private send(frame: LiveClientFrame): void {
    // A socket that is closing may throw. Its close follows, and everything is sent again on the next connection.
    try { this.socket?.send(JSON.stringify(frame)) } catch { /* see above */ }
  }

  private ping(everyMs: number): void {
    this.after(everyMs, () => {
      // The answer to the last ping did not come in a whole interval: the network is gone and no close will tell.
      if (!this.heard) { this.lost(); return }
      this.heard = false
      this.send({ type: "ping" })
      this.ping(everyMs)
    })
  }

  private receive(data: unknown): void {
    this.heard = true
    const frame = parseServerFrame(data)
    if (!frame) return
    if (frame.type === "ready") {
      if (this.state !== "connecting" || !Number.isFinite(frame.idleMs) || frame.idleMs <= 0) return
      this.state = "open"
      this.readyAt = this.clock.now().getTime()
      this.ping(Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(frame.idleMs / 3))))
      for (const shared of this.shared.values()) this.open(shared)
      return
    }
    if (frame.type === "gap") {
      for (const listener of this.listeners) this.report(listener, { reason: "gap" }, this.random() * this.timings.gapSpreadMs)
      return
    }
    const shared = "sub" in frame ? this.bySub.get(frame.sub) : undefined
    if (!shared) return
    if (frame.type === "subscribed") {
      shared.confirmed = true
      for (const watch of [...shared.watches]) {
        // Confirmed before means on an earlier connection: what changed in between was not heard.
        if (watch.confirmed) this.report(watch.listener, { reason: "gap" })
        watch.confirmed = true
        this.confirm(watch.listener)
      }
    } else if (frame.type === "signal") {
      const change: LiveChange = { reason: "changed", kind: frame.kind, ...(frame.id === undefined ? {} : { id: frame.id }) }
      for (const watch of [...shared.watches]) this.report(watch.listener, change)
    } else if (frame.type === "refused") this.end(shared, frame.reason === "limit" ? "limit" : "denied")
    else if (frame.type === "ended") this.end(shared, "ended")
  }
}
