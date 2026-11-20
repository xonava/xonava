# Predicates

Predicates are data, not executable source. Nodes use an explicit operator and operands. Implementations MUST validate field allowlists, value types, nesting depth, node count, disjunction count, and membership-list size before execution.

Mandatory scope and authorization predicates are combined with caller filters using logical AND and cannot be removed, weakened, or replaced by caller input. Empty destructive predicates and always-true destructive predicates are rejected unless an explicitly authorized all-row operation exists.

## Evaluation semantics

Every implementation — the in-memory evaluator, every SQL compiler, and every language port — MUST produce identical results. The conformance suite `predicate-semantics` (`packages/testing/conformance/vectors/predicate-semantics.json`) is normative; SQL compilers MUST additionally pass a differential test against the in-memory evaluator.

### Three-valued logic

A condition evaluates to TRUE, FALSE, or UNKNOWN. `and`, `or`, and `not` follow the Kleene truth tables (FALSE dominates `and`, TRUE dominates `or`, `not UNKNOWN` is UNKNOWN). An empty `and` is TRUE and an empty `or` is FALSE. Only the root of a predicate collapses UNKNOWN to "no match", exactly like a SQL `WHERE` clause. Implementations MUST NOT collapse UNKNOWN at leaves or inner nodes; doing so makes `not` admit rows whose values are unknown.

A field absent from a record is NULL. Implementations MUST read only the record's own fields (never inherited or prototype properties).

### Comparison

A comparison operator (`eq`, `neq`, `gt`, `lt`, `gte`, `lte`, `between`, `in`, `isTrue`, `isFalse`) yields UNKNOWN when either operand is NULL or when the operands are not comparable. Operands are comparable only when they are of the same kind:

| Kind | Order |
|---|---|
| number | numeric; NaN is not comparable |
| bigint | exact integer order; see "Integers beyond 2^53" |
| string | case-sensitive Unicode code-point order (identical to UTF-8 byte order); never locale collation |
| boolean | `false < true` |
| instant | by time, at millisecond precision; an instant is also comparable with a strict RFC 3339 `full-date` (UTC midnight) or `date-time` string. Lenient host date parsing MUST NOT be used. |

Any other pair is not comparable: in particular the string `"100"` and the number `100` are different values (this prevents identifier type confusion), and structured values, arrays, and NaN are never comparable. Incomparable values MUST NOT compare as equal. Adapters MUST hydrate typed columns (for example SQL DECIMAL/NUMERIC, which many drivers return as strings) into the value kind the entity declares before in-memory evaluation.

### Integers beyond 2^53

A bigint row value compares exactly with a bigint, and exactly with a number whose magnitude is at most `Number.MAX_SAFE_INTEGER` (fractions allowed). It is NOT comparable (UNKNOWN) with a number beyond that magnitude, with an infinity, or with NaN: SQL engines coerce a bigint/double comparison through binary64, which rounds above 2^53, so the oracle refuses to decide what a database may decide differently. A bigint is never comparable with a string, boolean or instant. `NaN` is never comparable with anything (a database may order it, PostgreSQL ranks it above every number; the fail-closed recheck below turns that disagreement into an error). The negative zero equals zero.

### Instant precision

Milliseconds are the normative precision of an instant. A `date-time` string may carry up to nine fractional digits, but any digit beyond the millisecond MUST be `0` (`.123000Z` is `.123Z`); a string with a non-zero sub-millisecond digit is not an instant: the evaluator yields UNKNOWN, and a policy `datetime` literal with one is a validation error (`PolicyValidationError`), because a database compares microseconds while core holds milliseconds and the two would disagree. A `Date` has millisecond precision by construction. Equal instants written with different offsets (`+05:30`, `-05:00`, `+00:00`) are equal.

### Push-down is an optimisation, not the authority

The mandatory scope or authorization predicate is pushed down into the query, and the core evaluator is the oracle for it. A plan-constrained `findMany` therefore re-evaluates EVERY returned row against the required predicate:

- the repository projection is widened with every field the predicate reads (one shared mechanism with the tenant field), and the widened fields are stripped afterwards, so the caller receives exactly the projection it asked for;
- a row that lacks a predicate field after widening means the adapter ignored the widened projection: `ConfigurationError`, never "trusted to the filter";
- a row that carries every field but fails the recheck means the database and the oracle disagree (a push-down bug, for example a stored `NaN` that PostgreSQL's ordering admits to `gt(n, 1)`): `PersistenceError`. It is not silently dropped, because a dropped row also corrupts page and total counts. Both errors are detail-free (no row, field, value or predicate);
- `findOneWhere` fails the same way for a returned row that fails the predicate;
- cursor pages are rechecked like any page. A cursor predicate is pagination, not authorization: only the required predicate is rechecked;
- `countUpTo` returns a number and cannot be rechecked. It stays pushed down, so an operation that uses it relies on the `predicate.pushdownEquivalence` guarantee (certification.md): the adapter's compiler proved against the oracle, with a real database, that it returns exactly the rows the evaluator accepts.

### Temporal columns

Entities hydrate `date` fields as `YYYY-MM-DD` strings or as `Date` values at UTC midnight, and `datetime` fields as `Date` values. A SQL temporal column (date, timestamp/datetime, time) compares natively as a temporal value whenever the literal is a strict RFC 3339 `full-date` or `date-time`, or a `Date`. That matches the in-memory rule for those representations, and the column's index stays usable. Implementations MUST bind such literals in a time-zone-free form, never through a driver's local-time serialization. The engine's own text form of the column's type (what a string-mode column hydrates, and so what cursor values carry) also compares natively. Any other string compares with the column's text form when rows hydrate as strings, and is not comparable (UNKNOWN) when rows hydrate as `Date`. A `date` field compares as a calendar date: portable predicates compare it with `full-date` literals. A `date-time` literal against a date column is cast by the engine and is not portable. Engine-native enums (PostgreSQL) compare natively only for equality and membership, so indexes stay usable; a literal that is not a member equals no row. Ordering comparisons and sort keys use the label text by code point, exactly as in memory: declaration order would make an authorization scope such as `lessThan` disagree with the record decision. Temporal literals outside an engine's input range never reach it. PostgreSQL receives its own input form, including BC and five-digit years; an instant before its lower limit (4714-11-24 BC) compares against `-infinity` rather than as a constant, because PostgreSQL date/timestamp columns may hold `-infinity`/`infinity`, which are not above/below such an instant the way every finite value is (`gt`/`gte` select all rows except `-infinity`, `lt`/`lte` select only `-infinity`, `eq` nothing, `neq` every non-NULL row; NULL stays UNKNOWN under `not`). MySQL stores DATE/DATETIME years 0000-9999 (it documents only 1000-9999); an instant outside 0000-9999 compares as a constant, since every stored value lies inside it. Driver-text literals (the engine's own text form of the column, which string-mode rows hydrate and cursor values carry) are passed through only when the engine accepts them: on PostgreSQL its date/timestamp output form, including the ` BC` suffix and five-digit years, with offsets up to ±15:59 (one before the lower limit is the out-of-range comparison above); on MySQL years 0000-9999 and no offset. Otherwise they compare as text. A MySQL `TIMESTAMP` column compares in the connection's `time_zone`, so an instant is bound as `FROM_UNIXTIME(<epoch seconds, millisecond precision>)`: the server renders it in the session zone and reads the column in the same zone, which is exact in any session zone and needs no UTC session. The column stays bare, so an index stays usable. An instant before the epoch lies below every stored value and one beyond `FROM_UNIXTIME`'s range (year 3001) above every one, and both compare as constants. The engine's own text form of a `TIMESTAMP` is relative to the session zone by nature and is passed through as text. `DATE`/`DATETIME` columns hold no zone and compare against a UTC literal. Collation is a property of the schema, not the session: a repository created with `mysqlBinaryCollation: true` verifies once, before its first predicate query, that every mapped character column uses a NO PAD binary collation, and fails closed with `ConfigurationError` otherwise (a failed check is not remembered, so the next call checks again).

### Null tests

`isNull`, `isNotNull`, `isEmpty`, `isNotEmpty`, `eq(field, null)` and `neq(field, null)` are two-valued, like SQL `IS NULL` / `IS NOT NULL`. `isEmpty` is TRUE for NULL and the empty string.

### Text matching

`contains`, `startsWith`, and `endsWith` are case-sensitive and match literally (no wildcard characters). They yield UNKNOWN for a NULL or non-string field. An empty needle matches every non-null string. SQL compilers MUST NOT rely on case-insensitive `LIKE` (SQLite, and MySQL under a `_ci` collation); they must use an exact construct such as `instr`/`substr` or a binary collation. With `mysqlBinaryCollation: true` the MySQL compiler compares the bare column and gives text literals an explicit `utf8mb4_0900_bin` collation, so the comparison is binary and index-friendly; the column MUST itself use a NO PAD binary collation.

### Membership

`in` is `field = ANY(list)` under three-valued logic. NULL members of the list are ignored. An empty list (after removing NULLs) is FALSE, even for a NULL field. A NULL field with a non-empty list is UNKNOWN. An array-valued field is not comparable with a scalar list.

### Resource limits

Evaluators MUST reject predicates nested more deeply than 256 levels with a validation error rather than exhausting the stack.
