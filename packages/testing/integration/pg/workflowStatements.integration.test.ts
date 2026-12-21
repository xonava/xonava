import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { applyWorkflowStep } from "@xonava/core/workflow"
import { DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { openPgFixture, pgCertificationUrl } from "./database.js"
import { claim, startInstance } from "../shared/workflowSignalBuffering.js"

/** The statements the store really sends (every query on the pool and on a checked-out connection), counted on a real database. */
describe("PostgreSQL workflow store statement counts", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  const statements: string[] = []
  const first = (text: string) => text.trim().split(/\s+/)[0]!
  const counted = {
    query: (text: string, values?: unknown[]) => { statements.push(first(text)); return pool.query(text, values) },
    connect: async () => { const client = await pool.connect(); return { query: (text: string, values?: unknown[]) => { statements.push(first(text)); return client.query(text, values) }, release: () => client.release() } },
  }
  const store = new DrizzlePgWorkflowStore(counted as never, { schema: "framework_test" })
  const run = `wsc${Date.now()}`
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(() => pool.end())

  it("commits a plain step with one statement and a step that waits for a signal in a transaction", async () => {
    await startInstance(store, `${run}-plain`)
    const { claim: held, fence } = await claim(store, `${run}-plain`)
    statements.length = 0
    expect(await store.commit(fence, { ...held.instance, status: "pending", currentStep: "next" })).toBe(true)
    expect(statements).toEqual(["UPDATE"])
    const stored = await store.get(`${run}-plain`)
    expect(stored).toMatchObject({ status: "pending", currentStep: "next", revision: held.instance.revision + 1 })
    // The fence is spent: the same commit again, and a lapsed lease, are refused exactly as before.
    expect(await store.commit(fence, { ...held.instance, status: "pending", currentStep: "again" })).toBe(false)

    await startInstance(store, `${run}-wait`)
    const waiting = await claim(store, `${run}-wait`)
    statements.length = 0
    expect(await store.commit(waiting.fence, applyWorkflowStep(waiting.claim.instance, { kind: "wait", signal: "go" }, new Date()))).toBe(true)
    expect(statements).toEqual(["BEGIN", "SELECT", "UPDATE", "UPDATE", "COMMIT"])
  })

  it("delivers a signal to a non-waiting instance in four statements, wakes a waiting one in five, and still answers a duplicate", async () => {
    await startInstance(store, `${run}-sig`)
    statements.length = 0
    expect(await store.deliverSignal({ id: `${run}-s1`, instanceId: `${run}-sig`, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(statements).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"])
    expect(await store.deliverSignal({ id: `${run}-s1`, instanceId: `${run}-sig`, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })

    await startInstance(store, `${run}-sigwait`)
    const { claim: held, fence } = await claim(store, `${run}-sigwait`)
    expect(await store.commit(fence, applyWorkflowStep(held.instance, { kind: "wait", signal: "go" }, new Date()))).toBe(true)
    statements.length = 0
    expect(await store.deliverSignal({ id: `${run}-s2`, instanceId: `${run}-sigwait`, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(statements).toEqual(["BEGIN", "SELECT", "INSERT", "WITH", "COMMIT"])
    expect(await store.get(`${run}-sigwait`)).toMatchObject({ status: "pending", resumeSignalId: `${run}-s2` })
  })
})
