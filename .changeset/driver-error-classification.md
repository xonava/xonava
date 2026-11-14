---
"@xonava/core": patch
"@xonava/adapters": patch
---

Classified driver errors. `PersistenceError`, `RetryablePersistenceError` and `TransactionRolledBackError` in `@xonava/core/domain` carry a readonly `classification` of type `PersistenceFailureClassification` (`deadlock`, `serialization_failure`, `lock_timeout`, `unique_violation` or `unknown`); `ConflictError` and `TimeoutError` carry it when the database failure is recognised. The PostgreSQL, MySQL and D1 adapters set it from engine codes (PostgreSQL SQLSTATE 40P01, 40001, 55P03, 23505; MySQL errno 1213, 1205, 1062; D1 `SQLITE_BUSY`, `SQLITE_LOCKED` and `UNIQUE constraint failed`) found along the bounded `cause` chain that drizzle wraps drivers in. The field never carries driver messages, SQL or values, anything unrecognised is `unknown`, and the error types themselves are unchanged.
