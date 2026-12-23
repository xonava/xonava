import type { JobExecutionContext, JobProgress, JobResult, StoredJob } from "../../execution"
import type { ObjectStore, PutObjectInput } from "../../object-store"
import { sha256Hex } from "../../serialization/sha256"

export const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
export const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

export function memoryObjects(chunk = 7) {
  const entries = new Map<string, Uint8Array>()
  const store: ObjectStore = {
    put(input: PutObjectInput) {
      entries.set(input.key, (input.body as Uint8Array).slice())
      return Promise.resolve({ key: input.key, contentLength: input.contentLength })
    },
    get({ key }) {
      const bytes = entries.get(key)
      if (!bytes) return Promise.resolve(null)
      let at = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (at >= bytes.length) controller.close()
          else controller.enqueue(bytes.slice(at, (at += chunk)))
        },
      })
      return Promise.resolve({ body, metadata: { key, contentLength: bytes.length } })
    },
    head: () => Promise.resolve(null),
    delete: ({ key }) => Promise.resolve(entries.delete(key)),
  }
  const add = (key: string, text: string): { key: string; sha256: string } => {
    entries.set(key, encode(text))
    return { key, sha256: sha256Hex(encode(text)) }
  }
  return { store, entries, add }
}

/** One job, its claim and its progress, with the fencing that matters to the bulk engine. */
export function fakeJob() {
  const job = { id: "job-1", status: "running", currentAttempt: 1, claimToken: "claim-1", fence: { resource: "job:job-1" } } as unknown as StoredJob & { status: string }
  let progress: JobProgress | null = null
  const writes: unknown[] = []
  const hooks: { beforeWrite?: () => void; afterWrite?: () => void } = {}
  const stores = {
    jobs: { getById: () => Promise.resolve({ ...job }) },
    progress: {
      read: () => Promise.resolve(progress && structuredClone(progress)),
      write(_fence: unknown, sequence: number, value: { checkpoint?: Record<string, unknown> }) {
        hooks.beforeWrite?.()
        if (sequence !== (progress?.sequence ?? 0)) throw new Error("stale sequence")
        progress = { jobId: job.id, attempt: job.currentAttempt, sequence: sequence + 1, updatedAt: "", checkpoint: structuredClone(value.checkpoint!) }
        writes.push(progress.checkpoint)
        hooks.afterWrite?.()
        return Promise.resolve(progress)
      },
    },
  }
  const context = <T>(payload: T, signal?: AbortSignal) => ({
    jobId: job.id, attempt: job.currentAttempt, payload, ...(signal ? { signal } : {}),
    executionScope: { kind: "tenant", tenantId: "t1" },
    authority: { identity: { actor: { id: "u1" } }, authority: { scopeId: "s" } },
  }) as unknown as JobExecutionContext & { payload: T }
  return { job, stores, context, hooks, writes, checkpoint: <T>() => progress?.checkpoint as T }
}

export const failureCode = (result: JobResult): string | undefined => (result.error as { code?: string } | undefined)?.code
