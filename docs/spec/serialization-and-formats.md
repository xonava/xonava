# Serialization and durable formats

## Scope and canonicalization

Canonical serialization MUST be deterministic for all accepted values, MUST reject unsupported/cyclic/over-limit inputs, and MUST produce the same bytes for semantically identical accepted data. Fingerprints MUST bind a declared namespace and canonical payload.

The certified canonical JSON profile is `jcs-rfc8785-v1` with UTF-8 and `sha256-v1`. It follows RFC 8785 ordering/number serialization, rejects lone surrogates, non-finite numbers, unsafe integers, cycles, class instances, and unencoded timestamp/binary values, and enforces registered resource ceilings. Typed timestamps use RFC 3339 UTC milliseconds; binary uses canonical unpadded base64url. See [canonical JSON](serialization/canonical-json.md).

## Envelopes and versions

A durable envelope MUST identify its format and version. Writers MUST emit only the configured current version. Readers MUST accept explicitly registered supported versions, reject unknown future/unsupported versions, and perform deterministic validated upcasting where declared. Reader/writer deployment order MUST ensure every reader understands a version before writers emit it.

No obsolete pre-canonical reader is part of the current contract. Format version, specification version, package version, and adapter certification version are distinct.

## Durable codecs in persistence

A durable codec (`DurableCodec`: `key`, `encode`, `decode`, optional `preserves` and `encodedSchema`) maps a domain value to a canonical JSON value and back. A `custom` entity field names one by key (`durableCodec`); the registry is the entity's `durableCodecs`. Three forms exist and MUST NOT be mixed:

- the **domain** form is what repositories take and return (a `bigint`, a `Date`, an object);
- the **encoded** form is `codec.encode(domain)`: the value stored in the column, and the **wire** form, so every HTTP request and response body, the OpenAPI schema (`encodedSchema`), the typed client, cursor values, predicate literals (including those of ABAC policies), semantic atomic-batch command values and the before and after images of audit and outbox records carry it;
- nothing else is stored.

Persistence applies the codec in exactly three places: the repository the Drizzle provider builds for each dialect (domain view: it encodes writes and decodes rows), the CRUD handlers' access to persistence (wire view: the inverse, so handlers and hooks see the encoded form), and the semantic atomic-batch planner (command values are validated, not converted, because they are already encoded). Raw datasource access is outside it.

An encode result MUST pass `assertDurableRoundTrip` (decode then encode returns the same value) and be canonical JSON before it is written; otherwise the write MUST fail with no partial mutation (`ValidationError` when the caller's value is at fault, `PersistenceError` when stored data or the codec is). A stored value that does not decode MUST be a `PersistenceError`; error messages MUST NOT contain the value or the codec's own message. The decorated repository exposes only the methods the framework knows how to translate; any other method is absent, never passed through untranslated.

A codec MAY declare `preserves: { equality?: boolean, order?: boolean }`; `order: true` requires `equality: true`, and an unknown key or a non-boolean is a `ConfigurationError`. Absence of the declaration means nothing is preserved. The declaration is an attestation by the codec author and is not verified by running the codec.

| Use of a codec field | Requires |
|---|---|
| `eq`, `neq`, `in`; a field in `filterableColumns` | `preserves.equality` |
| `gt`, `gte`, `lt`, `lte`, `between`; a sort, cursor pagination, `sortableColumns`, `listDefaults.sortColumn` | `preserves.order` |
| `isNull`, `isNotNull` | nothing |
| `contains`, `startsWith`, `endsWith`, `isEmpty`, `isNotEmpty`, `isTrue`, `isFalse`, `includesAny`, `includesAll`; `searchableColumns` | refused always |

A use that is not allowed MUST be a `ConfigurationError`: at entity definition for the column lists, and at plan or request time for a predicate, sort, cursor or ABAC policy (an HTTP filter or sort the caller chose answers 400, a stored policy answers a configuration failure). A literal in a predicate or a cursor MUST be the canonical encoded form of a value (decode then encode returns it), otherwise `ValidationError`. A provider that does not declare `capabilities.durableCodecs` MUST be refused for an entity with codec fields.

Traceability: `packages/core/src/serialization/durableCodec.ts`, `packages/core/src/persistence/durableFields.ts`, `packages/adapters/src/drizzle-shared/semanticBatch.ts`, `packages/adapters/src/http/durableAbac.ts`.

## Errors and conformance

Unsupported values, malformed bytes/envelopes, unknown versions, limit excess, and failed validation MUST be explicit format/validation errors; partial decoding MUST NOT be returned as valid. Conformance uses exact cross-language vectors for bytes, digests, envelopes, versions, rejection cases, resource limits, upcasting, and fingerprints.

Traceability: `packages/core/src/serialization`, `packages/core/src/spec`; exact vectors and codec tests.
