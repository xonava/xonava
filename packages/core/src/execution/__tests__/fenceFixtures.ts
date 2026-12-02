import { createFencingToken, fencingResource, fencingTokensEqual, type FencingToken } from "../../domain/fencing"

/** The fence a job store hands out for the claim `owner`/`token` on job `id`. */
export const jobFence = (id: string, owner = "worker-1", token = "claim-1"): FencingToken => createFencingToken(fencingResource("job", id), owner, token)
export const scheduleFence = (id: string, owner = "worker-1", token = "claim-1"): FencingToken => createFencingToken(fencingResource("schedule", id), owner, token)
export const workflowFence = (id: string, owner = "worker-1", token = "claim-1"): FencingToken => createFencingToken(fencingResource("workflow", id), owner, token)

/** The fence of a stored job's live claim, or null when it holds none. */
export const jobFenceOf = (job: { readonly id: string; readonly leaseOwner: string | null; readonly claimToken: string | null }): FencingToken | null =>
  job.leaseOwner !== null && job.claimToken !== null ? jobFence(job.id, job.leaseOwner, job.claimToken) : null

/** Whether `fence` is exactly the fence of the job's live claim. */
export const holdsJobFence = (job: { readonly id: string; readonly leaseOwner: string | null; readonly claimToken: string | null }, fence: FencingToken): boolean => {
  const live = jobFenceOf(job)
  return live !== null && fencingTokensEqual(live, fence)
}
