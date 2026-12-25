# Custom endpoints

This specification defines the two wrappers for routes that an entity does not generate: the declared read and the custom write. A wrapper MUST NOT decide anything differently from the generated routes; where a rule exists for those, it applies here.

## Admission

Both wrappers MUST run these steps in this order, and stop at the first refusal: request metadata and target validation, session and scope resolution, CSRF (writes), refusal of an anonymous caller (401), the verified permission bundle of the module (403), module, action and capability (403), rate limit (429). No application code that loads or changes data may run before the last of them. The counter of a custom read is separate from that of a write with the same module and action.

## Declared read

- A read is declared once, with a route contract (`GET`, JSON output, authenticated). Only a declaration the framework validated MAY be served: a copy, a cast or a deserialized object is refused. The contract and the compiled route binding MUST agree.
- Path and query parameters are validated by the contract. A query parameter the contract does not declare is refused with 400.
- `load` gets persistence that cannot write and that is limited to the tenant of a tenant route.
- The declaration MUST state what the answer holds: an entity and the place of its records, or `"plain"`. There is no default.
- With an entity, the caller MUST also hold the entity's own read permission. Each record MUST be a whole row (every declared field present) inside the caller's row scope; otherwise the request fails and nothing is sent. The entity's field rules are decided on the stored values, with the same projection as the generated list and detail.
- The order is: row limit, field rules, output contract, cache. A stored answer therefore never holds a value its readers may not see.
- A list longer than `maxRows` (default 100, ceiling 10,000) is an error. It MUST NOT be cut silently.
- Properties the output does not declare are removed. A declared property that is missing or has the wrong type is an error, except a field the rules hid. The error names places, not values.
- Every response carries `Cache-Control: no-store`.

## Cached answers of a declared read

- Caching is off unless declared, and the declaration names every entity that is read. Each of them MUST have a cache of its own and live in the scope of the route.
- The key holds the route, the scope, the security partition of each bundle that decided the answer (`securityCachePartition`, `securityCacheScope`), the caller unless sharing is declared, the canonical validated input, and a digest of the declaration.
- An answer MUST be read live, and not stored, in the cases the generated list does so: no digest, no `cacheScopeKey`, or a requested consistency class.
- The entry carries the tags of every named entity, so a generated write, a custom write with `changes` and `invalidateEntityCache` retire it. A write to an entity that is not named does not.

## Declared changes of a custom write

- `changes` names entities, or is a function of the validated request that is evaluated before the reservation of the idempotency key.
- After the commit the cached answers of each entity are retired, and only then are its live topics signalled. When retiring fails, nothing is signalled and the request fails with the write committed.
- The tags are part of the durable receipt of the write. A retry that finds the write committed but not completed MUST retire and signal before it answers, also when the response cannot be rebuilt.
- A signal that cannot be sent MUST NOT fail the write.
- Refused at startup: `changes` with `invalidateTags` or `live.changed`, an empty list, an entity twice, an entity of another scope, and a cached entity without a cache adapter or on an operation whose idempotency is `"forbidden"`.
