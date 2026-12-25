import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import { createPostgresLiveBus, type LivePgListenClient } from "@xonava/adapters/live-postgres"
import { runLiveBusContractTests } from "../../src/contracts/live-bus"
import { pgCertificationUrl } from "./database.js"

const connectionString = pgCertificationUrl()
const pool = new pg.Pool({ connectionString, max: 4 })
afterAll(async () => { await pool.end() })

let channels = 0
function busOn(channel: string) {
  const clients: pg.Client[] = []
  const connect = async (): Promise<LivePgListenClient> => { const client = new pg.Client({ connectionString }); await client.connect(); clients.push(client); return client }
  return { bus: createPostgresLiveBus({ publisher: pool, connect, channel }), clients }
}

runLiveBusContractTests("PostgreSQL LISTEN/NOTIFY", () => {
  const channel = `live_contract_${process.pid}_${channels++}`
  const first = busOn(channel); const second = busOn(channel)
  return {
    first: first.bus, second: second.bus,
    // The server ends the connection, as a failover or an administrator does.
    loseSubscription: async () => {
      const { rows } = await second.clients.at(-1)!.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      await pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid])
    },
  }
})

describe("PostgreSQL live bus", () => {
  it("sends with the commit of the transaction it publishes in, and nothing after a rollback", async () => {
    const channel = `live_tx_${process.pid}`
    const client = await pool.connect()
    const { bus } = busOn(channel)
    const inTransaction = createPostgresLiveBus({ publisher: client, connect: () => Promise.reject(new Error("not used")), channel })
    const received: string[] = []
    const stop = await bus.subscribe((_scope, messages) => { for (const message of messages) received.push(message.kind) })
    try {
      await client.query("BEGIN"); await inTransaction.publish("s1", [{ topic: "orders", kind: "rolled-back" }]); await client.query("ROLLBACK")
      await client.query("BEGIN"); await inTransaction.publish("s1", [{ topic: "orders", kind: "committed" }])
      await bus.publish("s1", [{ topic: "orders", kind: "other" }])
      await expect.poll(() => received).toEqual(["other"])
      await client.query("COMMIT")
      await expect.poll(() => received).toEqual(["other", "committed"])
    } finally { await stop(); client.release() }
  })

  it("leaves no connection after the last listener stops", async () => {
    const { bus, clients } = busOn(`live_end_${process.pid}`)
    const stops = await Promise.all([bus.subscribe(() => undefined), bus.subscribe(() => undefined)])
    expect(clients).toHaveLength(1)
    const { rows } = await clients[0]!.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    const alive = async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [rows[0]!.pid])).rowCount
    await stops[0]!(); expect(await alive()).toBe(1)
    await stops[1]!(); await expect.poll(alive).toBe(0)
  })

  it("drops a notification that is not a batch, and goes on", async () => {
    const channel = `live_junk_${process.pid}`
    const events: string[] = []
    const received: unknown[] = []
    const bus = createPostgresLiveBus({ publisher: pool, channel, telemetry: { emit: (event) => { events.push(event.name) } }, connect: async () => { const client = new pg.Client({ connectionString }); await client.connect(); return client } })
    const stop = await bus.subscribe((_scope, messages) => { received.push(...messages) })
    try {
      await pool.query("SELECT pg_notify($1, 'hello')", [channel])
      await bus.publish("s1", [{ topic: "orders", kind: "changed" }])
      await expect.poll(() => received).toHaveLength(1)
      expect(events).toEqual(["live.bus.message_dropped"])
    } finally { await stop() }
  })
})
