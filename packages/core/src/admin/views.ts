import type { StoredJob } from "../execution/types"
import type { WorkflowInstance } from "../workflow/types"
import type { OutboxDeliveryRecord } from "../events/durability/outboxStore"
import type { JobView, OutboxView, WorkflowView } from "./types"

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString())

/** Durable job data for an operator. The claim token and fence (a live lease's secret) and the stored authority never leave the store. */
export function jobView(job: StoredJob, options: { readonly includePayload?: boolean } = {}): JobView {
  return {
    id: job.id, jobType: job.jobType, jobVersion: job.jobVersion, status: job.status, scope: job.scope, tenantId: job.tenantId,
    priority: job.priority, attempts: job.currentAttempt, maxAttempts: job.maxAttempts ?? null,
    runAt: job.runAt.toISOString(), nextAttemptAt: iso(job.nextAttemptAt),
    leaseOwner: job.leaseOwner, leaseExpiresAt: iso(job.leaseExpiresAt),
    idempotencyKey: job.idempotencyKey, correlationId: job.correlationId, partitionKey: job.partitionKey,
    lastError: job.lastError, hasAuthority: job.authority !== null && job.authority !== undefined,
    createdAt: job.createdAt.toISOString(), startedAt: iso(job.startedAt), completedAt: iso(job.completedAt),
    ...(options.includePayload === true ? { payload: job.payload, resultPayload: job.resultPayload, metadata: job.metadata } : {}),
  }
}

export function workflowView(instance: WorkflowInstance, options: { readonly includeVariables?: boolean; readonly children?: readonly WorkflowInstance[] } = {}): WorkflowView {
  const failure = instance.failure ?? null
  return {
    id: instance.id, workflowType: instance.workflowType, workflowVersion: instance.workflowVersion, scope: instance.executionScope,
    status: instance.status, currentStep: instance.currentStep, stepAttempt: instance.stepAttempt, compensationStack: [...instance.compensationStack],
    waitingSignal: instance.waitingSignal, wakeAt: iso(instance.wakeAt), outcome: instance.outcome, revision: instance.revision,
    failure: failure === null ? null : { code: failure.code, message: failure.message, step: failure.step, phase: failure.phase, attempt: failure.attempt, at: failure.at.toISOString() },
    leaseOwner: instance.leaseOwner, leaseExpiresAt: iso(instance.leaseExpiresAt), hasAuthority: instance.authority !== null && instance.authority !== undefined,
    createdAt: instance.createdAt.toISOString(), updatedAt: instance.updatedAt.toISOString(),
    parentId: instance.parentId ?? null, childKey: instance.childKey ?? null, depth: instance.depth ?? 0,
    ...(options.children === undefined ? {} : { children: options.children.map((child) => ({ id: child.id, key: child.childKey ?? "", status: child.status, outcome: child.outcome })) }),
    ...(options.includeVariables === true ? { variables: instance.variables } : {}),
  }
}

export function outboxView(record: OutboxDeliveryRecord, options: { readonly includePayload?: boolean } = {}): OutboxView {
  return {
    messageId: record.envelope.messageId, scopeId: record.scopeId, eventType: record.envelope.eventType, payloadVersion: record.envelope.payloadVersion,
    occurredAt: record.envelope.occurredAt, idempotencyKey: record.idempotencyKey, state: record.state, attempt: record.attempt,
    claimOwner: record.claim?.owner ?? null, claimLeaseExpiresAt: record.claim?.leaseExpiresAt ?? null,
    nextAttemptAt: record.nextAttemptAt ?? null, publishedAt: record.publishedAt ?? null,
    lastFailure: record.lastFailure === undefined ? null : { code: record.lastFailure.code, occurredAt: record.lastFailure.occurredAt },
    ...(options.includePayload === true ? { payload: record.envelope.payload } : {}),
  }
}
