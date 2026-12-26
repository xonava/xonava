import { createJobRegistry, dispatchDueJobs } from "@xonava/core/execution"
export const capability = [createJobRegistry, dispatchDueJobs]
