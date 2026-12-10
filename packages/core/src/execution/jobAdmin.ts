import { ConfigurationError } from "../domain/errors"
import { validateAdminPage, type AdminPageRequest } from "../domain/adminPaging"
import type { IoArgs, JobRequester, JobStatus, JobTransitionResult, StoredJob } from "./types"

export const JOB_STATUSES: readonly JobStatus[] = Object.freeze(["pending", "running", "succeeded", "retrying", "failed", "dead_letter", "cancelled"])
/** Statuses an operator may send back to `pending`: the two a job reaches by running out of attempts or failing permanently. */
export const REQUEUEABLE_JOB_STATUSES: readonly JobStatus[] = Object.freeze(["failed", "dead_letter"])

export interface ListJobsArgs extends IoArgs {
  /** The scope the listing reads: a tenant requester sees its tenant's jobs only; platform and system requesters their own scope's jobs. */
  readonly requester: JobRequester
  readonly status?: JobStatus
  readonly jobType?: string
  /** Page size; defaults to `DEFAULT_ADMIN_PAGE_LIMIT`, at most `MAX_ADMIN_PAGE_LIMIT`. */
  readonly limit?: number
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string
}

/** Newest first (descending job id; ids are time-ordered). `nextCursor` is null on the last page. */
export interface JobPage {
  readonly jobs: readonly StoredJob[]
  readonly nextCursor: string | null
}

export interface RequeueJobArgs extends IoArgs {
  readonly jobId: string
  readonly requester: JobRequester
}

/**
 * What an operator tool needs from a job store beyond `JobStore`. Both calls are scoped by the requester exactly as the store's
 * other requester calls are.
 *
 * `requeue` sends a `failed` or `dead_letter` job back to `pending` in one compare-and-set on its status and scope: attempts are
 * reset to 0, it is due now, and its lease, completion time and result are cleared (the last error stays for diagnosis). Its stored
 * execution authority is untouched, so the job runs again under the authority it was enqueued with, never under the operator's.
 * A job in any other status (including a running one, whose owner holds the fence), outside the requester's scope, or unknown is
 * not applied: `{ applied: false, reason: "INVALID_STATE" }`.
 */
export interface JobAdminPort {
  list(args: ListJobsArgs): Promise<JobPage>
  requeue(args: RequeueJobArgs): Promise<JobTransitionResult>
}

export interface ValidatedJobList extends AdminPageRequest {
  readonly status?: JobStatus
  readonly jobType?: string
}

export function validateJobList(args: Pick<ListJobsArgs, "status" | "jobType" | "limit" | "cursor">): ValidatedJobList {
  const page = validateAdminPage(args)
  if (args.status !== undefined && !JOB_STATUSES.includes(args.status)) throw new ConfigurationError(`Job status must be one of ${JOB_STATUSES.join(", ")}`)
  if (args.jobType !== undefined && (typeof args.jobType !== "string" || args.jobType.length === 0)) throw new ConfigurationError("Job type filter must be a non-empty string")
  return Object.freeze({ ...page, ...(args.status === undefined ? {} : { status: args.status }), ...(args.jobType === undefined ? {} : { jobType: args.jobType }) })
}
