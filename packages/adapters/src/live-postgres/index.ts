/** The live bus over PostgreSQL `LISTEN/NOTIFY`, for an application that has a database and no broker. See docs/guides/live-updates.md. */
import { ConfigurationError, FrameworkCoreError, settingsWithDefaults, TimeoutError, UnavailableError, type SettingRules } from "@xonava/core/domain"
import { systemClock, type TimerClock } from "@xonava/core/kernel"
import { decodeLiveBatch, deliverLiveBatch, encodeLiveBatch, liveGapBatch, type LiveBus, type LiveMessage } from "@xonava/core/live"
import { assertIoActive, type IoContext } from "@xonava/core/operation"
import { emitTelemetry, type TelemetryPort } from "@xonava/core/telemetry"

/** What publishes: a `pg` `Pool` or `Client`. Given the client of an open transaction, PostgreSQL sends at its commit. */
export interface LivePgQueryable {
  query(text: string, values?: unknown[]): Promise<unknown>
}

/** A connected `pg` `Client` used for nothing else. A pooled connection, or one behind a transaction pooler, cannot listen. */
export interface LivePgListenClient extends LivePgQueryable {
  on(event: "notification", listener: (message: { channel: string; payload?: string | undefined }) => void): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  on(event: "end", listener: () => void): unknown
  end(): Promise<void>
}

export interface PostgresLiveBusOptions {
  readonly publisher: LivePgQueryable
  /** Opens a new dedicated connection: `async () => { const client = new pg.Client(config); await client.connect(); return client }`. */
  readonly connect: () => Promise<LivePgListenClient>
  /** Lower-case letters, digits and `_`, at most 63. Everything that may `NOTIFY` on it can end connections. Default `xonava_live`. */
  readonly channel?: string
  /** How often the listening connection is tested, so that a silently lost one is noticed. Default 30000. */
  readonly heartbeatMs?: number
  /** The time limit of connecting, of `LISTEN` and of one heartbeat. Default 10000. */
  readonly connectTimeoutMs?: number
  /** The wait before the first try to connect again. It doubles with each failure. Default 250. */
  readonly baseDelayMs?: number
  /** The longest wait before another try to connect. Default 30000. */
  readonly maxDelayMs?: number
  readonly telemetry?: TelemetryPort
  readonly clock?: TimerClock
  readonly random?: () => number
}

/** PostgreSQL refuses a payload of 8000 bytes or more. */
const MAX_PAYLOAD_BYTES = 7_999
type BusTimings = Required<Pick<PostgresLiveBusOptions, "heartbeatMs" | "connectTimeoutMs" | "baseDelayMs" | "maxDelayMs">>
export const POSTGRES_LIVE_BUS_RULES: SettingRules<BusTimings> = Object.freeze({
  heartbeatMs: { default: 30_000, min: 1_000, max: 3_600_000 }, connectTimeoutMs: { default: 10_000, min: 100, max: 600_000 },
  baseDelayMs: { default: 250, min: 10, max: 60_000 }, maxDelayMs: { default: 30_000, min: 100, max: 3_600_000 },
})
const CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/

type Listener = (scopeId: string, messages: readonly LiveMessage[]) => void

export function createPostgresLiveBus(options: PostgresLiveBusOptions): LiveBus {
  const channel = options.channel ?? "xonava_live"
  const { heartbeatMs, connectTimeoutMs, baseDelayMs, maxDelayMs } = options
  const timings = settingsWithDefaults("PostgreSQL live bus", POSTGRES_LIVE_BUS_RULES, { heartbeatMs, connectTimeoutMs, baseDelayMs, maxDelayMs }) as BusTimings
  if (timings.baseDelayMs > timings.maxDelayMs) throw new ConfigurationError(`PostgreSQL live bus refused: baseDelayMs is ${timings.baseDelayMs}, more than maxDelayMs ${timings.maxDelayMs}. Fix: raise maxDelayMs or lower baseDelayMs.`)
  if (typeof channel !== "string" || !CHANNEL.test(channel)) throw new ConfigurationError("PostgreSQL live bus refused: the channel must be 1 to 63 lower-case letters, digits and _, and not start with a digit. Fix: pass for example \"xonava_live\".")
  const clock = options.clock ?? systemClock
  const subscription = new PostgresSubscription(options.connect, channel, timings, clock, options.random ?? Math.random, options.telemetry)
  return Object.freeze({
    async publish(scopeId: string, messages: readonly LiveMessage[], io?: IoContext): Promise<void> {
      const payloads = encodeLiveBatch(scopeId, messages, MAX_PAYLOAD_BYTES)
      assertIoActive(io, clock)
      if (payloads.length > 0) await options.publisher.query("SELECT pg_notify($1, payload) FROM unnest($2::text[]) AS payload", [channel, payloads])
    },
    subscribe: (listener: Listener) => subscription.add(listener),
  })
}

/** One listening connection for all listeners of the bus: opened for the first, closed after the last, replaced when it is lost. */
class PostgresSubscription {
  private readonly listeners = new Map<symbol, Listener>()
  private client: LivePgListenClient | undefined
  private opening: Promise<void> | undefined
  /** The retry while the connection is lost, the next heartbeat while it is not. */
  private timer: unknown
  private lost = false
  /** Changes when the last listener leaves, so that an attempt under way does not outlive it. */
  private epoch = 0

  constructor(
    private readonly connect: () => Promise<LivePgListenClient>,
    private readonly channel: string,
    private readonly timings: BusTimings,
    private readonly clock: TimerClock,
    private readonly random: () => number,
    private readonly telemetry: TelemetryPort | undefined,
  ) {}

  async add(listener: Listener): Promise<() => Promise<void>> {
    const key = Symbol("live-listener")
    this.listeners.set(key, listener)
    // While the connection is being replaced, a new listener waits for the gap like the others.
    if (!this.client && !this.lost) {
      try { await (this.opening ??= this.open().finally(() => { this.opening = undefined })) } catch (error) {
        await this.remove(key)
        throw new UnavailableError("The live bus could not listen", error)
      }
    }
    return () => this.remove(key)
  }

  private async remove(key: symbol): Promise<void> {
    if (!this.listeners.delete(key) || this.listeners.size > 0) return
    this.epoch++
    this.lost = false
    this.opening = undefined
    this.cancelTimer()
    const client = this.client
    this.client = undefined
    if (client) await this.discard(client)
  }

  private async open(): Promise<void> {
    const epoch = this.epoch
    const connecting = this.connect()
    let client: LivePgListenClient
    try { client = await this.answered(connecting) } catch (error) {
      // It may still connect after it was given up.
      void connecting.then((late) => this.discard(late), () => undefined)
      throw error
    }
    let ended = false
    const onLost = (): void => { ended = true; if (this.client === client) this.onLost(client) }
    // The error listener stays for good: `pg` can report one after `end`, and without a listener it would end the process.
    client.on("error", onLost)
    client.on("end", onLost)
    client.on("notification", (message) => {
      if (epoch !== this.epoch || ended || message.channel !== this.channel || message.payload === undefined) return
      const batch = decodeLiveBatch(message.payload)
      if (batch) deliverLiveBatch(this.listeners.values(), batch.scopeId, batch.messages)
      else this.event("live.bus.message_dropped", "warn")
    })
    try {
      await this.answered(client.query(`LISTEN "${this.channel}"`))
      if (ended) throw new UnavailableError("The live bus connection ended")
      if (epoch !== this.epoch) throw new UnavailableError("The live bus has no listener left")
    } catch (error) {
      void this.discard(client)
      throw error
    }
    this.client = client
    this.scheduleHeartbeat(client)
  }

  private scheduleHeartbeat(client: LivePgListenClient): void {
    this.timer = this.clock.setTimeout(() => {
      this.answered(client.query("SELECT 1")).then(
        () => { if (this.client === client) this.scheduleHeartbeat(client) },
        (error: unknown) => { if (this.client === client) this.onLost(client, error) },
      )
    }, this.timings.heartbeatMs)
  }

  private onLost(client: LivePgListenClient, error?: unknown): void {
    this.cancelTimer()
    this.client = undefined
    this.lost = true
    this.event("live.bus.lost", "error", error)
    void this.discard(client)
    this.scheduleRetry(this.timings.baseDelayMs)
  }

  private scheduleRetry(delay: number): void {
    // Half fixed and half random, so the processes of one database do not all return together.
    this.timer = this.clock.setTimeout(() => {
      const epoch = this.epoch
      this.open().then(() => {
        this.lost = false
        this.event("live.bus.recovered", "info")
        const gap = liveGapBatch()
        deliverLiveBatch(this.listeners.values(), gap.scopeId, gap.messages)
      }, (error: unknown) => {
        if (epoch !== this.epoch) return
        this.event("live.bus.reconnect_failed", "warn", error)
        this.scheduleRetry(Math.min(this.timings.maxDelayMs, delay * 2))
      })
    }, delay / 2 + this.random() * delay / 2)
  }

  private async answered<T>(work: Promise<T>): Promise<T> {
    let timer: unknown
    const limit = new Promise<never>((_resolve, reject) => { timer = this.clock.setTimeout(() => reject(new TimeoutError("The live bus connection did not answer")), this.timings.connectTimeoutMs) })
    try { return await Promise.race([work, limit]) } finally { this.clock.clearTimeout(timer) }
  }

  private async discard(client: LivePgListenClient): Promise<void> {
    try { await this.answered(client.end()) } catch { /* it was already gone */ }
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer)
    this.timer = undefined
  }

  private event(name: string, severity: "info" | "warn" | "error", error?: unknown): void {
    emitTelemetry(this.telemetry, { name, severity, timestamp: this.clock.now(), attributes: error === undefined ? {} : { errorCode: error instanceof FrameworkCoreError ? error.code : "UNKNOWN" } })
  }
}
