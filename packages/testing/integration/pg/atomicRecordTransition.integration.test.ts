import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PgAtomicRecordBackend } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"

const TABLE = "df_atomic_transition_records"
type Counter = { n: number }

describe("PostgreSQL atomic record transition", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  const statements: string[] = []
  const counted = {
    connect: async () => {
      const client = await pool.connect()
      return { query: (text: string, values?: unknown[]) => { statements.push(text.trim().split(/\s+/)[0]!); return client.query(text, values) }, release: () => client.release() }
    },
  }
  const backend = new PgAtomicRecordBackend<{ id: string }, Counter>({ pool: counted as never, table: TABLE, encodeKey: (key) => key.id })
  beforeAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${TABLE}; CREATE TABLE ${TABLE} (record_key text PRIMARY KEY, record jsonb, revision bigint NOT NULL DEFAULT 0)`) })
  afterAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${TABLE}`); await pool.end() })

  const bump = (key: { id: string }) => backend.transact(key, (current, now) => ({ record: { n: (current?.n ?? 0) + 1 }, result: now }))

  it("takes four statements for an existing row and six for the first transition of a key, and stores what the old sequence stored", async () => {
    await bump({ id: "first" })
    statements.length = 0
    await bump({ id: "first" })
    expect(statements).toEqual(["BEGIN", "WITH", "UPDATE", "COMMIT"])
    statements.length = 0
    await bump({ id: "fresh" })
    expect(statements).toEqual(["BEGIN", "WITH", "INSERT", "WITH", "UPDATE", "COMMIT"])
    const rows = (await pool.query<{ record_key: string; record: Counter; revision: string }>(`SELECT record_key, record, revision FROM ${TABLE} WHERE record_key IN ('first', 'fresh') ORDER BY record_key`)).rows
    expect(rows).toEqual([{ record_key: "first", record: { n: 2 }, revision: "2" }, { record_key: "fresh", record: { n: 1 }, revision: "1" }])
  })

  it("reads the clock after it holds the row lock: a transition that waited sees a time no earlier than the lock holder's commit", async () => {
    await bump({ id: "locked" })
    const holder = await pool.connect()
    try {
      await holder.query("BEGIN")
      await holder.query(`SELECT 1 FROM ${TABLE} WHERE record_key = 'locked' FOR UPDATE`)
      const waiting = bump({ id: "locked" })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const released = (await holder.query<{ at: Date }>("SELECT clock_timestamp() AS at")).rows[0]!.at
      await holder.query("COMMIT")
      const seen = (await waiting) as unknown as Date
      expect(seen.getTime()).toBeGreaterThanOrEqual(released.getTime())
    } finally { holder.release() }
  })

  it("serializes concurrent transitions of one key without losing an update", async () => {
    await Promise.all(Array.from({ length: 12 }, () => bump({ id: "race" })))
    expect((await pool.query<{ record: Counter }>(`SELECT record FROM ${TABLE} WHERE record_key = 'race'`)).rows[0]!.record).toEqual({ n: 12 })
  })
})
