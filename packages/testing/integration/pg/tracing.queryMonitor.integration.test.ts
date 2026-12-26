/** The query monitor's scopes and tracing on together: one request, its operation and the job it enqueues. */
import pg from "pg"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { createOpenTelemetryTracing } from "@xonava/adapters/opentelemetry"
import { createQueryMonitor, monitorPg } from "@xonava/adapters/query-monitor"
import { createDrizzleJobStore, createDrizzlePersistenceProvider, createPgSession } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { createJobRegistry, dispatchDueJobs } from "@xonava/core/execution"
import { injectTraceContext } from "@xonava/core/telemetry"
import { createFetchHandler } from "../../../adapters/src/fetch/index.js"
import { createMutationHandler } from "../../../adapters/src/http/createMutationHandler.js"
import { defineMutation } from "../../../adapters/src/http/defineMutation.js"
import { contractSchema as s } from "../../../adapters/src/openapi/contractSchema.js"
import { defineRouteContract } from "../../../adapters/src/openapi/routeContract.js"
import { withRoute } from "../../../adapters/src/http/__tests__/customReadFixture.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { allowUnrestricted } from "../shared/allowUnrestricted.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "trace_monitor"
const { jobs, jobExecutions } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL: query monitor scopes with tracing on", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  it("labels the request's and the job's statements, and keeps one trace with the expected spans", async () => {
    const monitor = createQueryMonitor({ slowMs: 60_000 })
    const monitored = monitorPg(monitor, pool)
    const exporter = new InMemorySpanExporter()
    const tracing = createOpenTelemetryTracing(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).getTracer("integration"))
    const db = drizzle(monitored)
    const jobStore = createDrizzleJobStore(createPgSession(db as never), { jobsTable: jobs, executionsTable: jobExecutions, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(jobExecutions) as never } })
    const requester = { scope: "platform", actorId: "trace-worker" } as const
    const registry = createJobRegistry()
    registry.register({
      type: "monitored.job", version: 1, scope: "platform", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1,
      decodePayload: (input) => input as Record<string, unknown>,
      execute: async () => { await monitored.query(`SELECT count(*) AS in_job FROM ${SCHEMA}.jobs WHERE job_type = $1`, ["monitored.job"]); return { success: true } },
    })
    const definition = {
      key: "test.create", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted("id"), atomicity: { kind: "standard", mode: "required" },
      execute: async ({ operation }: { operation: any }) => { // eslint-disable-line @typescript-eslint/no-explicit-any
        await monitored.query(`SELECT count(*) AS in_operation FROM ${SCHEMA}.jobs`)
        await jobStore.enqueue({ requester, job: { executionScope: { kind: "platform", platformKey: "test" } as never, jobType: "monitored.job", jobVersion: 1, payload: {}, runAt: new Date(Date.now() - 1_000), traceContext: injectTraceContext(operation.services.tracing, operation.traceSpan)! }, authority: operation.captureExecutionAuthority({ definitionVersion: 1 }) })
        return { ok: true }
      },
    }
    const contract = defineRouteContract({ operationId: "createItem", method: "POST", path: "/items", body: s.object({}), output: s.object({ ok: s.boolean() }), successStatus: 200, idempotency: "forbidden" })
    const mutation = defineMutation({ contract, moduleKey: "monitored", action: "create", skipCapabilityCheck: true, operation: definition as never, toInput: () => ({}) })
    const write = createMutationHandler(withRoute({
      adapterDeps: { tracing, assertValidCsrf: () => undefined, resolveAbacBundle: async () => allowAllAbacBundle("monitored"), resolveModuleAuthorizationFacts: allowAllModuleFacts },
      requestNormalization: canonicalRequestNormalization(),
      scope: { scope: "platform" },
      runtimeCapabilities: { deferredExecution: false, cache: false },
      createPersistence: () => createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never }),
      getCacheAdapter: () => Promise.reject(new Error("no cache is configured")),
    }, contract, { operationKey: "test.create", mutation: { allowed: true } }), mutation)
    const handler = createFetchHandler(write, { runWithin: monitor.runWithin })

    const response = await handler(new Request("https://trace.test/items", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), {})
    expect(response.status, await response.clone().text()).toBe(200)
    await dispatchDueJobs({ store: jobStore, registry, workerId: "monitored-jobs", leaseDurationMs: 30_000, claimLimit: 10, requester, tracing, runWithin: monitor.runWithin })

    const scopesOf = (part: string) => monitor.snapshot().queries.filter((query) => query.shape.includes(part)).map((query) => `${query.scope.kind} ${query.scope.key}`)
    expect(scopesOf("in_operation")).toEqual(["http POST /items"])
    expect(scopesOf("insert into")).toContain("http POST /items")
    expect(scopesOf("in_job")).toEqual(["job monitored.job"])

    const spans = exporter.getFinishedSpans()
    const only = (name: string) => { const found = spans.filter((span) => span.name === name); expect(found, name).toHaveLength(1); return found[0]! }
    const http = only("xonava.http.request")
    const operation = only("xonava.operation")
    const job = only("xonava.job.run")
    expect(operation.parentSpanContext?.spanId).toBe(http.spanContext().spanId)
    expect(job.parentSpanContext?.spanId).toBe(operation.spanContext().spanId)
    expect(new Set([http, operation, job].map((span) => span.spanContext().traceId)).size).toBe(1)
  })
})
