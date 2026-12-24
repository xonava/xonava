/** Resumable export and erasure requests. A request row holds ids and counts, never row values. */
export type GovernanceRequestKind = "export" | "erasure"
export type GovernanceRequestState = "requested" | "running" | "completed" | "blocked" | "failed"

export interface GovernanceRequest {
  readonly id: string
  readonly tenantId: string
  readonly kind: GovernanceRequestKind
  readonly subjectType: string
  readonly subjectId: string
  readonly state: GovernanceRequestState
  /** Advances with every write: two workers cannot both move one request forward. */
  readonly revision: number
  readonly reason: string
  readonly requestedBy: string
  /** Where the work stands, and what was done so far. */
  readonly progress: Readonly<Record<string, unknown>>
  readonly createdAt: Date
  readonly updatedAt: Date
  /** Export only: when the written objects are removed. */
  readonly expiresAt: Date | null
}

export interface GovernanceRequestStore {
  insert(request: GovernanceRequest): Promise<void>
  /** `undefined` for an unknown id and for another tenant's request. */
  get(tenantId: string, id: string): Promise<GovernanceRequest | undefined>
  /** Every request of the tenant about one subject, in id order: erasure uses it to find the subject's exports. */
  ofSubject(tenantId: string, subjectType: string, subjectId: string): Promise<readonly GovernanceRequest[]>
  /** Writes `next` only when the stored revision is `next.revision - 1`; false otherwise. */
  update(next: GovernanceRequest): Promise<boolean>
}
