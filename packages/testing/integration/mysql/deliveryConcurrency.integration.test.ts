import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import mysql, { type Pool } from "mysql2/promise"
import { outboxClaimFence, type OutboxDeliveryRecord } from "@xonava/core/events"
import { createMySqlLeaseStore, createMySqlOutboxStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl, openMySqlFixture, useOnlyMySqlDomains } from "./database.js"

useOnlyMySqlDomains(["events", "leases"])

const WORKERS = 32
const scopeId = "tenant:t1" as never

/**
 * InnoDB locks the gap around a row that is not there, so transactions that each lock their own missing row and then insert it block one
 * another. Relays deliver many new messages at once; every one must get through.
 */
describe("concurrent deliveries on MySQL", () => {
  let fixture: Pool
  let pool: Pool
  beforeAll(async () => {
    fixture = (await openMySqlFixture()).pool
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: WORKERS })
  })
  afterAll(async () => { await pool?.end(); await fixture?.end() })
  beforeEach(async () => { await fixture.query("DELETE FROM atomic_records") })

  it("appends, claims and publishes new messages in parallel", async () => {
    const outbox = createMySqlOutboxStore(pool)
    const failures: string[] = []
    for (let round = 0; round < 5; round++) {
      await Promise.all(Array.from({ length: WORKERS }, async (_, index) => {
        const key = { messageId: `m-${round}-${index}`, scopeId }
        try {
          await outbox.append({ envelope: { messageId: key.messageId } as never, scopeId, idempotencyKey: key.messageId, state: "pending", attempt: 0, claim: null } as OutboxDeliveryRecord)
          const claim = await outbox.claim(key, "relay", 60_000)
          await outbox.markPublished(key, outboxClaimFence(claim!)!)
        } catch (error) { failures.push(String((error as Error).message)) }
      }))
    }
    expect(failures).toEqual([])
    const [rows] = await fixture.query("SELECT COUNT(*) AS n FROM atomic_records WHERE record_state = 'published'")
    expect(Number((rows as { n: number }[])[0]!.n)).toBe(5 * WORKERS)
  })

  it("gives one message to one of many relays that race for it", async () => {
    const outbox = createMySqlOutboxStore(pool)
    const key = { messageId: "contended", scopeId }
    const record = { envelope: { messageId: key.messageId } as never, scopeId, idempotencyKey: key.messageId, state: "pending", attempt: 0, claim: null } as OutboxDeliveryRecord
    // Every relay finds no row and inserts the same one.
    await Promise.all(Array.from({ length: WORKERS }, () => outbox.append(record)))
    const claims = await Promise.all(Array.from({ length: WORKERS }, (_, index) => outbox.claim(key, `relay-${index}`, 60_000)))
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1)
  })

  it("gives a lease that never existed to one of many holders that race for it", async () => {
    const leases = createMySqlLeaseStore(pool)
    for (let round = 0; round < 5; round++) {
      const resource = { scopeId, namespace: "race", resourceId: `r-${round}` }
      const held = await Promise.all(Array.from({ length: WORKERS }, (_, index) => leases.acquire(resource, `holder-${index}`, 60_000)))
      expect(held.filter((lease) => lease !== null)).toHaveLength(1)
    }
  })
})
