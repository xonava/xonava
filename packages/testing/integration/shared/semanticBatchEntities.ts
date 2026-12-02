import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { SEMANTIC_BATCH_CONTRACT_ENTITY, SEMANTIC_BATCH_TYPED_ENTITY } from "../../src/index.js"

type Row = Record<string, unknown>

export interface SemanticContractRow { id: string; status: string; ownerId: string; version: number }
export interface SemanticTypedRow { id: string; tenantId: string; label: string; bornAt: Date | null; big: bigint | null; doc: unknown; note: string | null; blob: Uint8Array | null; version: number }

/** The descriptor the adapters register for the semantic batch contract entity. */
export const semanticContractDescriptor: VersionedEntityDescriptor<SemanticContractRow> = {
  name: SEMANTIC_BATCH_CONTRACT_ENTITY.name,
  primaryKey: "id",
  versionField: "version",
  fields: { id: { type: "string" }, status: { type: "string" }, ownerId: { type: "string" }, version: { type: "number" } },
}

/** The descriptor the adapters register for the typed, tenant-scoped contract entity. */
export const semanticTypedDescriptor: VersionedEntityDescriptor<SemanticTypedRow> = {
  name: SEMANTIC_BATCH_TYPED_ENTITY.name,
  primaryKey: "id",
  tenantField: "tenantId",
  versionField: "version",
  fields: {
    id: { type: "string" }, tenantId: { type: "string" }, label: { type: "string" }, bornAt: { type: "datetime", nullable: true }, big: { type: "integer", nullable: true },
    doc: { type: "json", nullable: true }, note: { type: "string", nullable: true }, blob: { type: "custom", nullable: true }, version: { type: "number" },
  },
}

/** Every row of an entity, ordered by id, through the adapter's repository (the value mapping applications see). */
export async function readThroughRepository(repository: { findMany(options: unknown): Promise<{ rows: Row[] }> }): Promise<Row[]> {
  return (await repository.findMany({ sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 100 } })).rows
}
