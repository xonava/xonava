# Domain primitives

## Scope and requirements

Domain defines principal, authority, execution scope, predicates, data classification, field access, ABAC policy/decisions, and canonical errors. Deferred work carries a `DurableExecutionAuthorityV1` (the durable provenance plus scope, causation, basis, issue time, revalidation policy and definition version; see [execution](execution.md#durable-execution-authority-normative)). Principal/scope facts MUST originate from trusted resolution. Predicates and policy values MUST be normalized/validated before evaluation. Decision combination MUST be deterministic, fail closed on invalid policy, and preserve denial reasons only at safe diagnostic boundaries.

## ABAC decision rules

Policies resolve by priority tier: the highest tier containing a policy whose condition is not FALSE for the record decides; any such deny denies, otherwise a TRUE allow allows, and a tier holding only UNKNOWN allows denies without falling through. Record decisions MUST agree with the compiled query scope under three-valued logic.

A global (record-less) capability decision MUST NOT be looser than the record decision for any record. It is therefore evaluated as if every record attribute were UNKNOWN: a deny that is not statically FALSE matches, only an unconditional allow grants, and a conditional allow claims its tier without granting, so it blocks lower-tier grants exactly as it would for a record whose attribute is NULL.

A field query grant (`fieldAccess.query`) is a record-less decision: queries are not evaluated per row. It therefore MUST be honoured only when it comes from an allow policy whose condition is unconditional; a grant from a conditional allow policy MUST NOT lift a query denial, because it would expose values of rows the record decision hides.

Policy literals for `date` fields are calendar dates (`YYYY-MM-DD`), never instants, so they match records hydrated either as `YYYY-MM-DD` strings or as UTC-midnight instants. Writes MUST supply `date` fields as `YYYY-MM-DD` strings or instants; any other string spelling is rejected (it would compare as a different value while storage casts it to the same date). Persistence MUST hydrate `date` columns as `YYYY-MM-DD` strings or instants; a full date-time string would not equal a calendar-date literal in record-level checks. A catalog `date` field is strict calendar dates by default (0.5.0; `strictDate` unset or `true`): a write MUST then supply a real `YYYY-MM-DD` string (calendar-valid, leap years respected); any `Date` (even at UTC midnight, because a driver serializes a `Date` in the process's local time zone and storage could write a different calendar day than the one authorized), number or other type is rejected with `ValidationError` before the write decision runs. A field MAY opt out with `strictDate: false`, which accepts a `Date` as an instant. `null` and absent values are not checked.

Framework-built mandatory scopes (structural and ABAC scopes) narrow a query but are not caller input: they MUST NOT consume the caller's query budget, and are bounded separately by hard evaluation limits, failing as configuration errors.

## Normalised policies

`normalizeAbacPolicy` produces the one representation every consumer reads: record decisions, the query scope, the compiled closures, and any SQL generated from policies. A generator MUST read this form and MUST NOT re-interpret `payload.conditions`.

- A `NormalizedAbacPolicy` is the policy (`source`, `moduleKey`, `effect` `"allow"` or `"deny"`, safe-integer `priority`, `payload`) plus `compiledConditions`, a [predicate](persistence/predicates.md) tree. In a bundle it is deep-frozen plain data: no `Date`, class instance or accessor.
- Nodes are `{kind:"and"|"or", filters}`, `{kind:"not", filter}`, `{kind:"literal", value}` and `{kind:"condition", field, op, value?}`. `field` is a catalog field. An empty `and` is TRUE and an empty `or` is FALSE.
- Activated policies use `eq`, `neq`, `gt`, `lt`, `gte`, `lte`, `between` (`{from?, to?}`), `in` (a list), `isTrue`, `isFalse`, `isNull` and `isNotNull`. `contains`, `startsWith`, `endsWith`, `isEmpty`, `isNotEmpty`, `includesAny`, `includesAll`, and ordering on `date` and `datetime` fields are refused at normalisation.
- A catalog field of type `membership` takes only the operator `includes`, with one `userAttr` or string `value`, and normalises to `memberIncludes`. It names a membership of the entity ([guide](../guides/access-through-related-rows.md)). An unresolved attribute is FALSE under allow and TRUE under deny. A record that lacks the members is UNKNOWN, never "no members".
- Values are strings, finite numbers, booleans and `null`, coerced to the field's catalog type. A `date` is `YYYY-MM-DD`; a `datetime` is an ISO-8601 UTC string.
- User attributes are already substituted with the values of the bundle's context, and no marker remains. An unresolved attribute has become the fail-closed constant of its effect (always TRUE for deny, always FALSE for allow). A representation that must not hold one caller's values has to start from the policy payload through the same compiler, not from a bundle.
- Policies combine only through the priority tiers above (`buildActionScope` for the query form). Bundle order is priority, scope, then `policyId`.
- PostgreSQL row security ([guide](../guides/row-level-security.md)) is such a representation. It MUST never admit a row the application's current policies refuse: a policy it was not generated from MUST refuse the table and command and be reported, an unresolved attribute MUST take the constant of its effect, and a policy it cannot express exactly MUST be refused at generation.

## Security and conformance

Authority attenuation MUST never add capabilities. Field access MUST be evaluated after row authorization. Classification MUST constrain disclosure/telemetry. Conformance covers hostile values, normalization, predicate evaluation, bundle integrity, tier decisions, attenuation, and redaction. Traceability: `@xonava/core/domain`; S1/V1.
