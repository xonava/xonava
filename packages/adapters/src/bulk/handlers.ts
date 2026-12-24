import type { SpanHandle } from "@xonava/core/telemetry"
import { jobTracing, observeHttpRequest } from "../http/httpTelemetry"
import { uuidv7 } from "uuidv7"
import { z } from "zod"
import {
  assertBulkFileOptions,
  bulkErrorReport,
  bulkExportJobType,
  bulkFilesCorrelation,
  bulkRequester,
  enqueueBulkCleanup,
  bulkImportJobType,
  bulkPartKey,
  createSha256,
  emptyImportCheckpoint,
  objectChunks,
  validateBulkImport,
  type BulkDefinition,
  type BulkExportCheckpoint,
  type BulkExportPayload,
  type BulkImportCheckpoint,
  type BulkImportPayload,
} from "@xonava/core/bulk"
import { ConfigurationError, ConflictError, NotFoundError, executionScopesEqual, principalRestriction, RequiredHeaderMissingError, UnauthorizedError, ValidationError, type RequestContext } from "@xonava/core/domain"
import { buildAuditRecord } from "@xonava/core/events"
import { JobIdempotencyConflictError, type JobProgressPort, type JobStore, type StoredJob } from "@xonava/core/execution"
import type { ObjectStore } from "@xonava/core/object-store"
import { canonicalJsonString } from "@xonava/core/serialization"
import { createDurableExecutionAuthority, durableProvenanceFromRequest, type DurableExecutionAuthorityV1 } from "@xonava/core/security"
import { resolveCsrfRequired } from "../http/createFrameworkWriteHandler"
import { normalizeCrudRequest } from "../http/crudHandlers/shared"
import { frameworkJson } from "../http/handleFrameworkCoreError"
import { parseJsonBodyText, readRequestBodyText, resolveRequestMetadata } from "../http/requestBody"
import { frameworkErrorResponse } from "../http/requestErrorReporter"
import type { CrudRuntime } from "../http/crud"
import type { BulkSession, createBulkPorts } from "./target"

export interface BulkHandlerDeps {
  readonly definition: BulkDefinition
  readonly runtime: CrudRuntime
  readonly ports: ReturnType<typeof createBulkPorts>
  readonly objects: ObjectStore
  readonly jobs: Pick<JobStore, "getById" | "getByIdempotencyKey" | "getByCorrelationId" | "enqueue" | "cancel">
  readonly progress: JobProgressPort
  /** The time limit of one job attempt. */
  readonly jobTimeoutMs: number
}

type Operation = "import" | "export"

/** The session of one request and its span, for the job a start enqueues. */
type RequestSession = BulkSession & { readonly span?: SpanHandle }

const uploadRef = z.object({ uploadId: z.string().uuid() }).strict()
const jobRef = z.object({ jobId: z.string().uuid() }).strict()
const exportRequest = z.object({
  format: z.enum(["csv", "ndjson"]),
  delimiter: z.string().length(1).optional(),
  formulaGuard: z.boolean().optional(),
  /** `filters`, `sorting` and `search` exactly as a list request writes them in its query string. */
  query: z.string().max(64 * 1024).optional(),
}).strict()

interface UploadDescriptor {
  readonly sha256: string
  readonly size: number
  readonly format: "csv" | "ndjson"
  readonly delimiter?: string
  readonly formulaGuard?: boolean
  readonly version?: string
}

/** Query parameters that page or shape a list; an export sets the paging itself and always writes its declared fields. */
const RESERVED_QUERY = ["cursor", "before", "limit", "page", "pageSize", "fields", "include", "total", "consistency", "maxLagMs"]

const encoder = new TextEncoder()
const hash = (text: string): string => createSha256().update(encoder.encode(text)).digestHex()

type Provenance = DurableExecutionAuthorityV1["provenance"]

/**
 * Removing files is the framework's own work. Stored with the restriction of an API key it would be refused once that key is
 * revoked, expired or rotated away, and the files would stay for good.
 */
function withoutKeyRestriction(provenance: Provenance): Provenance {
  if (principalRestriction(provenance.actor) === undefined) return provenance
  const { id, kind } = provenance.actor
  const actor = { id, kind, authentication: { kind: "authenticated" as const, method: "xonava-bulk-cleanup", authenticatedAt: provenance.issuedAt } }
  return { ...provenance, actor, subject: actor }
}

export function createBulkHttpHandlers(deps: BulkHandlerDeps) {
  const { definition, runtime, ports, objects, jobs, progress, jobTimeoutMs } = deps
  const moduleKey = definition.moduleKey

  /** Session, CSRF and the module action, as for every other request of the entity. */
  const handle = (operation: Operation, writes: boolean, work: (request: Request, session: RequestSession) => Promise<Response>) => (request: Request): Promise<Response> => observeHttpRequest(runtime.adapterDeps, request, `${moduleKey}.bulk.${operation}`, async (span) => {
    const metadata = resolveRequestMetadata(request, runtime.adapterDeps.resolveClientIp, runtime.adapterDeps.resolveHttpMetadata?.(request))
    try {
      const trusted: { session?: BulkSession["trusted"] } = {}
      const context: RequestContext = await normalizeCrudRequest({
        request,
        routeKey: operation === "import" ? "create" : "list",
        normalization: {
          ...runtime.requestNormalization,
          resolveTrustedSession: async (input) => {
            const session = await runtime.requestNormalization.resolveTrustedSession(input)
            if (session) trusted.session = session
            return session
          },
        },
        requestId: metadata.requestId,
        correlationId: metadata.correlationId,
        metadata: { requestId: metadata.requestId, ipAddress: metadata.ipAddress, userAgent: metadata.userAgent },
      })
      if (writes && resolveCsrfRequired(runtime.scope)) await runtime.adapterDeps.assertValidCsrf(request)
      if (context.identity.actor.kind === "anonymous" || !trusted.session) throw new UnauthorizedError()
      if (context.scope.kind === "application") throw new ConfigurationError("Bulk operations need a tenant, platform or system scope")
      await ports.assertModuleAction(context, operation)
      const response = await work(request, { context, trusted: trusted.session, ...(span === undefined ? {} : { span }) })
      response.headers.set("x-request-id", metadata.requestId)
      response.headers.set("x-correlation-id", metadata.correlationId)
      response.headers.set("cache-control", "no-store")
      return response
    } catch (error) {
      return frameworkErrorResponse(error, request, metadata)
    }
  })

  const audit = async (context: RequestContext, action: string, resourceId: string): Promise<void> => {
    if (!runtime.auditSinkFactory) return
    await runtime.auditSinkFactory(context).write(buildAuditRecord({
      id: uuidv7(),
      occurredAt: new Date(),
      actor: context.identity.actor,
      action: `${definition.entity.name}.${action}`,
      resourceType: definition.entity.name,
      resourceId,
      tenantId: context.scope.kind === "tenant" ? context.scope.tenantId : null,
      metadata: { scopeId: context.scopeId, requestId: context.requestId },
    }))
  }

  const json = async <T>(request: Request, schema: z.ZodType<T>): Promise<T> =>
    parseJsonBodyText(request, await readRequestBodyText(request, 128 * 1024), schema) as Promise<T>

  const queryId = (request: Request): string => {
    const id = new URL(request.url).searchParams.get("jobId")
    if (!id || !jobRef.shape.jobId.safeParse(id).success) throw new ValidationError("jobId must be a UUID")
    return id
  }

  /** The files of one principal in one scope. Another caller's ids resolve to other keys, so they find nothing. */
  const prefixOf = (context: RequestContext, kind: "uploads" | "exports"): string =>
    `bulk/${hash(context.scopeId)}/${moduleKey}/${kind}/${hash(context.identity.actor.id)}`

  const descriptorOf = async (context: RequestContext, uploadId: string): Promise<{ key: string; descriptor: UploadDescriptor }> => {
    const key = `${prefixOf(context, "uploads")}/${uploadId}`
    if (!(await objects.head({ key: `${key}.json` }))) throw new NotFoundError("Upload not found")
    let text = ""
    const decoder = new TextDecoder()
    for await (const chunk of objectChunks(objects, { key: `${key}.json` })) text += decoder.decode(chunk, { stream: true })
    return { key, descriptor: JSON.parse(text + decoder.decode()) as UploadDescriptor }
  }

  const importPayload = async (context: RequestContext, uploadId: string): Promise<BulkImportPayload> => {
    const { key, descriptor } = await descriptorOf(context, uploadId)
    return {
      moduleKey,
      format: descriptor.format,
      ...(descriptor.delimiter === undefined ? {} : { delimiter: descriptor.delimiter }),
      ...(descriptor.formulaGuard === undefined ? {} : { formulaGuard: descriptor.formulaGuard }),
      source: { key, sha256: descriptor.sha256, ...(descriptor.version === undefined ? {} : { version: descriptor.version }) },
    }
  }

  /** Stored before the files or the job that makes them, so that no file is ever left without its removal. */
  const manageFiles = async ({ context, span }: Pick<RequestSession, "context" | "span">, of: "upload" | "export", prefix: string, keptMs: number): Promise<void> => {
    await enqueueBulkCleanup({
      jobs,
      scope: context.scope as Exclude<RequestContext["scope"], { kind: "application" }>,
      actorId: context.identity.actor.id,
      authority: createDurableExecutionAuthority({
        from: { provenance: withoutKeyRestriction(durableProvenanceFromRequest(context)) },
        causation: { kind: "operation", operationId: context.requestId, operationKey: `${moduleKey}.cleanup` },
        basis: { kind: "system", reason: "bulk-file-cleanup" },
        definitionVersion: 1,
      }),
      payload: { moduleKey, of, prefix, round: 0 },
      runAt: new Date(Date.now() + keptMs),
      ...jobTracing(runtime.adapterDeps, span),
    })
  }

  const enqueue = async (session: RequestSession, request: Request, operation: Operation, payload: (key: string) => object, prefixOfFiles: (content: Record<string, unknown>) => string) => {
    const clientKey = request.headers.get("idempotency-key")?.trim()
    if (!clientKey) throw new RequiredHeaderMissingError("Idempotency-Key")
    if (clientKey.length > 200) throw new ValidationError("Idempotency-Key is too long")
    const { context } = session
    const scope = context.scope as Exclude<RequestContext["scope"], { kind: "application" }>
    const actorId = context.identity.actor.id
    const idempotencyKey = `bulk:${hash(`${context.scopeId}\n${actorId}\n${moduleKey}\n${operation}\n${clientKey}`)}`
    const jobType = operation === "import" ? bulkImportJobType(moduleKey) : bulkExportJobType(moduleKey)
    const requester = bulkRequester(scope, actorId)
    const content = payload(idempotencyKey) as Record<string, unknown>
    /** The job an earlier start with this key made, when it asked for the same thing. */
    const earlier = async (): Promise<StoredJob> => {
      const found = await jobs.getByIdempotencyKey({ key: idempotencyKey, requester })
      if (!found || found.jobType !== jobType || !executionScopesEqual(found.executionScope, scope) || canonicalJsonString(JSON.parse(found.payload)) !== canonicalJsonString(content)) {
        throw new ConflictError("Idempotency-Key was reused for a different request")
      }
      return found
    }
    const prefix = prefixOfFiles(content)
    if (operation === "export") await manageFiles(session, "export", prefix, definition.export!.lifetimeMs + jobTimeoutMs)
    const job = await jobs.enqueue({
      requester,
      job: { executionScope: scope, jobType, jobVersion: 1, payload: content, idempotencyKey, correlationId: bulkFilesCorrelation(prefix), ...jobTracing(runtime.adapterDeps, session.span) },
      authority: createDurableExecutionAuthority({
        from: { request: context },
        causation: { kind: "operation", operationId: context.requestId, operationKey: `${moduleKey}.${operation}` },
        basis: { kind: "grant" },
        definitionVersion: 1,
      }),
      // The store's fingerprint covers the run time, so a repeated start never matches it and is compared by content instead.
    }).catch((error: unknown) => {
      if (error instanceof JobIdempotencyConflictError) return earlier()
      throw error
    })
    await audit(context, `${operation}Started`, job.id)
    return job
  }

  /** The caller's own job of this entity; anything else does not exist for them. */
  const ownJob = async (context: RequestContext, jobId: string, operation: Operation): Promise<StoredJob> => {
    const scope = context.scope
    const actorId = context.identity.actor.id
    const job = await jobs.getById({ id: jobId, requester: scope.kind === "tenant" ? { scope: "tenant", tenantId: scope.tenantId, actorId } : { scope: "system" } })
    const jobType = operation === "import" ? bulkImportJobType(moduleKey) : bulkExportJobType(moduleKey)
    if (!job || job.jobType !== jobType || scope.kind === "application" || !executionScopesEqual(job.executionScope, scope) || job.authority?.provenance.actor.id !== actorId) {
      throw new NotFoundError("Job not found")
    }
    return job
  }

  const checkpointOf = async <T>(jobId: string): Promise<T | undefined> => (await progress.read(jobId))?.checkpoint as T | undefined

  /** Only the stable code of a job's last error; its message may name internal detail. */
  const errorCode = (job: StoredJob): string | undefined => job.lastError === null ? undefined : /^([A-Z][A-Z_]+):/.exec(job.lastError)?.[1] ?? "BULK_FAILED"

  const upload = handle("import", true, async (request, { context, span }) => {
    const rules = definition.import!
    const parameters = new URL(request.url).searchParams
    const format = parameters.get("format")
    const delimiter = parameters.get("delimiter")
    const file = assertBulkFileOptions({
      format: format as "csv",
      ...(delimiter === null ? {} : { delimiter }),
      ...(parameters.get("formulaGuard") === "false" ? { formulaGuard: false } : {}),
    })
    const size = Number(request.headers.get("content-length") ?? Number.NaN)
    if (!Number.isSafeInteger(size) || size < 0) throw new ValidationError("Content-Length is required to upload a file")
    if (size > rules.maxBytes) throw new ValidationError(`The file is larger than ${rules.maxBytes} bytes`)
    const uploadId = uuidv7()
    const key = `${prefixOf(context, "uploads")}/${uploadId}`
    await manageFiles({ context, ...(span === undefined ? {} : { span }) }, "upload", key, rules.uploadLifetimeMs)
    const sha = createSha256()
    let received = 0
    const measure = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > size) throw new ValidationError("The body is longer than Content-Length")
        sha.update(chunk)
        controller.enqueue(chunk)
      },
    })
    const body = (request.body ?? new Blob([]).stream()).pipeThrough(measure)
    const stored = await objects.put({ key, body, contentLength: size, signal: request.signal })
    if (received !== size) {
      await objects.delete({ key })
      throw new ValidationError("The body is shorter than Content-Length")
    }
    const descriptor: UploadDescriptor = { sha256: sha.digestHex(), size, ...file, ...(stored.version === undefined ? {} : { version: stored.version }) }
    const bytes = encoder.encode(JSON.stringify(descriptor))
    await objects.put({ key: `${key}.json`, body: bytes, contentLength: bytes.byteLength })
    return frameworkJson({ uploadId, sha256: descriptor.sha256, size }, { status: 201 })
  })

  const validate = handle("import", true, async (request, session) => {
    const { uploadId } = await json(request, uploadRef)
    const payload = await importPayload(session.context, uploadId)
    return frameworkJson(await validateBulkImport({ definition, objects, target: ports.target, session, payload, signal: request.signal }))
  })

  const start = handle("import", true, async (request, session) => {
    const { uploadId } = await json(request, uploadRef)
    const payload = await importPayload(session.context, uploadId)
    const job = await enqueue(session, request, "import", () => payload, () => payload.source.key)
    return frameworkJson({ jobId: job.id, status: job.status }, { status: 202 })
  })

  const status = handle("import", false, async (request, { context }) => {
    const job = await ownJob(context, queryId(request), "import")
    const checkpoint = await checkpointOf<BulkImportCheckpoint>(job.id) ?? emptyImportCheckpoint()
    return frameworkJson({
      jobId: job.id,
      status: job.status,
      rows: checkpoint.row,
      ...(checkpoint.totalRows === undefined ? {} : { totalRows: checkpoint.totalRows }),
      created: checkpoint.created,
      updated: checkpoint.updated,
      failed: checkpoint.failed,
      ...(errorCode(job) === undefined ? {} : { error: errorCode(job) }),
    })
  })

  const cancelJob = (operation: Operation) => handle(operation, true, async (request, { context }) => {
    const { jobId } = await json(request, jobRef)
    const job = await ownJob(context, jobId, operation)
    const scope = context.scope
    const actorId = context.identity.actor.id
    const result = await jobs.cancel({ jobId: job.id, requester: scope.kind === "tenant" ? { scope: "tenant", tenantId: scope.tenantId, actorId } : { scope: "system" }, reason: "BULK_CANCELLED: cancelled by the requester" })
    if (result.applied) await audit(context, `${operation}Cancelled`, job.id)
    return frameworkJson({ jobId: job.id, cancelled: result.applied })
  })

  const report = handle("import", false, async (request, { context }) => {
    const job = await ownJob(context, queryId(request), "import")
    const checkpoint = await checkpointOf<BulkImportCheckpoint>(job.id) ?? emptyImportCheckpoint()
    return new Response(bulkErrorReport(checkpoint), { headers: { "content-type": "application/x-ndjson", "content-disposition": `attachment; filename="import-${job.id}-errors.ndjson"` } })
  })

  const exportStart = handle("export", true, async (request, session) => {
    const body = await json(request, exportRequest)
    const file = assertBulkFileOptions({ format: body.format, ...(body.delimiter === undefined ? {} : { delimiter: body.delimiter }), ...(body.formulaGuard === undefined ? {} : { formulaGuard: body.formulaGuard }) })
    const query = body.query ?? ""
    const reserved = [...new URLSearchParams(query).keys()].find((name) => RESERVED_QUERY.includes(name))
    if (reserved !== undefined) throw new ValidationError(`An export does not take the list parameter ${reserved}`)
    // The first page is read now, so a filter or sort the list refuses is refused here, with the list's own message.
    await ports.source.page(session, query, null).catch((error: unknown) => {
      if (error instanceof Error && error.name === "BulkJobError") throw new ValidationError(error.message.replace(/^[A-Z_]+: /, ""))
      throw error
    })
    const job = await enqueue(session, request, "export", (key): BulkExportPayload => ({ moduleKey, ...file, query, prefix: `${prefixOf(session.context, "exports")}/${hash(key)}` }), (content) => content.prefix as string)
    return frameworkJson({ jobId: job.id, status: job.status }, { status: 202 })
  })

  const exportStatus = handle("export", false, async (request, { context }) => {
    const job = await ownJob(context, queryId(request), "export")
    const checkpoint = await checkpointOf<BulkExportCheckpoint>(job.id)
    const done = job.status === "succeeded" && checkpoint?.expiresAt !== undefined
    return frameworkJson({
      jobId: job.id,
      status: job.status,
      rows: checkpoint?.rows ?? 0,
      ...(done ? { expiresAt: checkpoint.expiresAt, parts: checkpoint.parts.map((part, index) => ({ part: index + 1, ...part })) } : {}),
      ...(errorCode(job) === undefined ? {} : { error: errorCode(job) }),
    })
  })

  const exportDownload = handle("export", false, async (request, session) => {
    const id = queryId(request)
    const asked = new URL(request.url).searchParams.get("part")
    if (asked === null) throw new ValidationError("part is required")
    const job = await ownJob(session.context, id, "export")
    const checkpoint = await checkpointOf<BulkExportCheckpoint>(job.id)
    const number = Number(asked)
    const part = job.status === "succeeded" && Number.isSafeInteger(number) ? checkpoint?.parts[number - 1] : undefined
    if (!part || checkpoint?.expiresAt === undefined) throw new NotFoundError("Export part not found")
    const payload = JSON.parse(job.payload) as BulkExportPayload
    const key = bulkPartKey(payload.prefix, number)
    if (Date.parse(checkpoint.expiresAt) <= Date.now()) {
      await Promise.all([...checkpoint.parts.map((_, index) => objects.delete({ key: bulkPartKey(payload.prefix, index + 1) })), objects.delete({ key: `${payload.prefix}/manifest.json` })])
      throw new NotFoundError("The export has expired")
    }
    // The caller must still be allowed to read the list the file came from.
    await ports.source.page(session, payload.query, null)
    const found = await objects.get({ key, signal: request.signal })
    if (!found) throw new NotFoundError("Export part not found")
    await audit(session.context, "exportDownloaded", job.id)
    const extension = payload.format === "csv" ? "csv" : "ndjson"
    return new Response(found.body as BodyInit, {
      headers: {
        "content-type": payload.format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson",
        "content-length": String(part.bytes),
        "content-disposition": `attachment; filename="${definition.entity.name}-${job.id}-${number}.${extension}"`,
        "x-content-sha256": part.sha256,
        "x-content-type-options": "nosniff",
      },
    })
  })

  return {
    ...(definition.import ? { upload, validate, start, status, cancel: cancelJob("import"), report } : {}),
    ...(definition.export ? { exportStart, exportStatus, exportDownload, exportCancel: cancelJob("export") } : {}),
  }
}
