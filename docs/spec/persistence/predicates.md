# Predicates

Predicates are data, not executable source. Nodes use an explicit operator and operands. Implementations MUST validate field allowlists, value types, nesting depth, node count, disjunction count, and membership-list size before execution.

Mandatory scope and authorization predicates are combined with caller filters using logical AND and cannot be removed, weakened, or replaced by caller input. Empty destructive predicates and always-true destructive predicates are rejected unless an explicitly authorized all-row operation exists.

## Evaluation semantics

Every implementation — the in-memory evaluator, every SQL compiler, and every language port — MUST produce identical results. The conformance suite `predicate-semantics` (`packages/testing/conformance/vectors/predicate-semantics.json`) is normative; SQL compilers MUST additionally pass a differential test against the in-memory evaluator.

### Three-valued logic

A condition evaluates to TRUE, FALSE, or UNKNOWN. `and`, `or`, and `not` follow the Kleene truth tables (FALSE dominates `and`, TRUE dominates `or`, `not UNKNOWN` is UNKNOWN). An empty `and` is TRUE and an empty `or` is FALSE. Only the root of a predicate collapses UNKNOWN to "no match", exactly like a SQL `WHERE` clause. Implementations MUST NOT collapse UNKNOWN at leaves or inner nodes; doing so makes `not` admit rows whose values are unknown.

A field absent from a record is NULL. Implementations MUST read only the record's own fields (never inherited or prototype properties).

### Compiled and indexed evaluation

An implementation MAY compile or index predicates, and the result MUST be indistinguishable from the interpreter's: the same truth value, evidence, errors and order of errors. Core compiles only the policies and action scopes of verified bundles and the rules of compiled rule sets, into closures (never into source text), once they have been used repeatedly; a predicate the compiler does not fully understand is interpreted. A record decision skips a policy only when the first equality its condition reaches is FALSE for the record: the record holds a primitive of the same kind with another value. A NULL, absent or other-kind value is UNKNOWN and the policy is evaluated.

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

### Durable codec fields

A predicate over a field with a durable codec compares the **encoded** form: the literal is the canonical encoded value, and an operator the codec does not preserve (equality for `eq`, `neq`, `in`; order for the range operators) is a `ConfigurationError`, as are the text, boolean and array operators. The rule and its table are in [durable codecs in persistence](../serialization-and-formats.md#durable-codecs-in-persistence); it applies to repository filters, HTTP filter parameters, semantic atomic-batch conditions and ABAC policy predicates alike.

### Push-down is an optimisation, not the authority

The mandatory scope or authorization predicate is pushed down into the query, and the core evaluator is the oracle for it. A plan-constrained `findMany` therefore re-evaluates EVERY returned row against the required predicate:

- the repository projection is widened with every field the predicate reads (one shared mechanism with the tenant field), and the widened fields are stripped afterwards, so the caller receives exactly the projection it asked for;
- a row that lacks a predicate field after widening means the adapter ignored the widened projection: `ConfigurationError`, never "trusted to the filter";
- a row that carries every field but fails the recheck means the database and the oracle disagree (a push-down bug, for example a stored `NaN` that PostgreSQL's ordering admits to `gt(n, 1)`): `PersistenceError`. It is not silently dropped, because a dropped row also corrupts page and total counts. Both errors are detail-free (no row, field, value or predicate);
- `findOneWhere` fails the same way for a returned row that fails the predicate;
- cursor pages are rechecked like any page. A cursor predicate is pagination, not authorization: only the required predicate is rechecked;
- `countUpTo` returns a number and cannot be rechecked. It stays pushed down, so an operation that uses it relies on the `predicate.pushdownEquivalence` guarantee (certification.md): the adapter's compiler proved against the oracle, with a real database, that it returns exactly the rows the evaluator accepts.

### Per-dialect behaviour the differential proves

Each built-in adapter proves `predicate.pushdownEquivalence` (certification.md): over a real database, `findMany` (with and without a projection that omits the predicate fields), `findOneWhere` and `countUpTo` return exactly the rows the evaluator admits, for every `predicate-semantics` vector, a seeded corpus of 1500 generated predicates and adversarial predicates. The differential found these disagreements, each now fixed in the compiler or refused:

| Dialect | Value kind | Behaviour |
|---|---|---|
| PostgreSQL | float and numeric columns (`double precision`, `real`, `numeric`) | The engine equates NaN with itself and orders it above every number; the compiler makes every comparison and membership test UNKNOWN for a NaN row (`> x AND (c <> 'NaN' OR NULL)`, `= x OR (c = 'NaN' AND NULL)`), so `not` cannot turn the engine's answer into TRUE. **Fixed.** Index trade-off: for `gt`, `gte` and `neq` the guard is a conjunct, so the comparison itself stays index-usable; for `eq`, `lt`, `lte` and `in` (and so the lower or upper half of `between`) the NaN row is UNKNOWN through an `OR`, which the planner cannot answer from a btree index on the column. Correctness comes first; an application that needs an index there should keep the column out of authorization predicates or index it as an expression the predicate matches. |
| PostgreSQL (`numeric`), MySQL (`DECIMAL`) | decimal columns of more than 15 digits | Entities hydrate a decimal as a JavaScript number, which holds 15 significant digits exactly; the database compares the exact decimal. A stored `99999999999999.9999` hydrates as the double `99999999999999.98`, so `eq(c, 99999999999999.98)` is true for the oracle and false in the database (and the recheck cannot see a row the database wrongly omits). A number compared with a column declared `numeric(p, s)` / `DECIMAL(p, s)` with `p` above 15, or an unconstrained PostgreSQL `numeric`, is therefore **refused** with a detail-free `ConfigurationError` (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `between`); NULL tests are answered, and a non-number literal is UNKNOWN as before. A column of precision 15 or less (MySQL's bare `DECIMAL` is `DECIMAL(10, 0)`) compares exactly and is proven equivalent. SQLite stores NUMERIC as doubles or integers and is not affected. |
| PostgreSQL | integer columns (`smallint`, `integer`, `bigint`) | The server types a bound literal as the column and raises an error for a fraction or a value beyond the type's range. The compiler orders the column against the integer bound (`gt x` is `gt floor(x)`, `gte x` is `gte ceil(x)`, and so on), equals nothing to a fraction, and decides a bound beyond the range itself (every non-NULL row, or none). **Fixed.** |
| PostgreSQL, MySQL | bigint columns (drizzle `bigint` in bigint mode, rows hydrate as bigint) | Comparable only with a number of safe-integer magnitude; any other literal (a string, a boolean, an instant, a number beyond 2^53, an infinity) is UNKNOWN, as are substring, emptiness and `isTrue`/`isFalse` tests. PostgreSQL raised an error for these, MySQL coerced `'5'` to `5`. **Fixed.** |
| PostgreSQL | text containing U+0000 | PostgreSQL text cannot hold it (the server rejects the parameter) and no row can contain it. A predicate with such a value (any operator, any text-compared column) is **refused** with a `ConfigurationError` instead of being approximated. |
| SQLite (D1) | `contains`, `startsWith`, `endsWith` | `length()` and `substr()` of TEXT stop at an embedded NUL, so `'a\0b'` answered `endsWith('a')`. The match compares the BLOB bytes (`instr`, `length`, `substr` of `CAST(c AS BLOB)`); well-formed UTF-8 is self-synchronizing, so a byte match is a character match. **Fixed.** |

Found equivalent, with the value domains the suites state: instants at millisecond precision, offsets and RFC 3339 forms, TIMESTAMP and DATETIME ranges, text case, Unicode and trailing spaces (MySQL `_ci` collations included), LIKE metacharacters, `numeric` and `decimal` against doubles (for decimal columns of precision 15 or less; wider ones are refused, above), bigint beyond 2^53 against safe-integer literals.

Values a dialect cannot store faithfully through its driver cannot be rows, so they are outside the differential, and the suites declare each as a rule: NaN and the infinities in MySQL `DOUBLE`/`DECIMAL`, in PostgreSQL `numeric(p, s)` (infinities only) and through the D1 binding (a JSON number: they arrive as NULL, and a NUMERIC column would keep their text); integers beyond 2^53 through D1 (rows return as JavaScript numbers); years 0000-0099 of a PostgreSQL timestamp through the driver; instants outside 1970-01-01 00:00:01 to 2038-01-19 03:14:07 UTC in a MySQL `TIMESTAMP`; text containing U+0000 on PostgreSQL. Core's query validation also refuses, before any adapter sees them, non-finite numbers, integers beyond 2^53 and bigint literals in a caller's predicate.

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
