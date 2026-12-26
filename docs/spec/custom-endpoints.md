# Custom endpoints

This specification defines the two wrappers for routes that an entity does not generate, the declared read and the declared mutation, and the admission that every route shares. A wrapper MUST NOT decide anything differently from the generated routes; where a rule exists for those, it applies here.

## Admission

List, detail, create, update, delete, a declared read and a declared mutation MUST run these steps in this order, in one function, and stop at the first refusal:

1. request metadata and target validation (400)
2. session and scope resolution (401, 403)
3. CSRF, for a write (403)
4. refusal of an anonymous caller (401); a public read is admitted here by the entity's own public policies instead
5. the verified permission bundle of the module, then module, action and capability (403)
6. feature flag, when declared (404 or 403)
7. rate limit, when declared (429)
8. quota, when declared (429)

No application code that loads or changes data may run before the last of them. An action that no policy grants is refused with 403 on every route, a list and an included relation too. Each route has its own rate-limit counter.

## Flag and quota

- `flag` and `quota` have the same names and settings on an entity (for every route, or for each), a read and a mutation. A declared one whose service the runtime does not have, and a quota the service does not know, MUST be refused at startup.
- Only the value `true` is on. An off flag answers with the 404 of a path nobody serves, or 403 when declared. A flag that cannot be read is off, unless the declaration says `"fail-open"`. An abort or a passed deadline of the request is never read as a flag value.
- The contract of a route MUST say what its gates add: `rateLimited` for a rate limit or a quota, 404 `NOT_FOUND` for a flag that hides the route. The API document of an entity says so by itself.
- The quota counts a mutation under a key made of the idempotency scope, the operation key and the request's idempotency key. A retry with that key MUST NOT be counted again, and a refused consume MUST NOT count. A unit is not given back when the request fails after it was counted.
- With idempotency `"required"` a missing or malformed key is refused before the quota. With `"derived"` the quota is counted once the key is known, after the body was checked. With `"forbidden"`, and for a read, each request counts.
- A quota for each principal on a public route is refused at startup: every anonymous caller is the same principal.

## Declared mutation

- A mutation is declared once, with a route contract (not `GET`, JSON or empty output, authenticated). Only a declaration the framework validated MAY be served.
- The idempotency mode of the contract and of the operation, the CSRF setting of the contract and of the runtime, and the binding and the contract MUST agree; a difference is refused at startup.
- The result is sent as the output contract declares it. Properties it does not declare are removed, and a result that does not match is an error that names places, not values.

## Application

`createApplication` composes `CRUD()`, `createReadHandler` and `createMutationHandler` over one runtime and MUST NOT decide anything else. The same request gets the same answer, audit record, cache clearing, live signals and counters from it as from the handlers alone. It refuses at startup an unknown setting, a name, route key or method and path used twice, and a declaration that was not made by its `define` function.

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

## Declared changes of a mutation

- `changes` names entities, or is a function of the validated request that is evaluated before the reservation of the idempotency key.
- After the commit the cached answers of each entity are retired, and only then are its live topics signalled. When retiring fails, nothing is signalled and the request fails with the write committed.
- The tags are part of the durable receipt of the write. A retry that finds the write committed but not completed MUST retire and signal before it answers, also when the response cannot be rebuilt.
- A signal that cannot be sent MUST NOT fail the write.
- A function may also name cache tags of the application (`{ tags }`), which are retired with the others.
- Refused at startup: an empty list, an entity twice, an entity of another scope, and a cached entity without a cache adapter or on an operation whose idempotency is `"forbidden"`.
