-- Idempotency scope width (0.5.0, docs/KNOWN-LIMITATIONS.md, "Upgrading to 0.5.0: idempotency scopes").
-- Since 0.5.0 every idempotency scope starts with the execution scope id, `fscope:v1:<base64url canonical JSON>`. A tenant HTTP write scope
-- (`<scope id>:<module>:<action>:principal:<scope id>:<actor kind>:<actor id>:<subject kind>:<subject id>`) holds that id twice, so with a UUID tenant and UUID
-- actor and subject ids it is longer than the 255 characters 0001 allowed. The idempotency table scope, and the scope id columns of the job
-- and outbox tables (a bare scope id, up to about 190 characters for ASCII ids but more for a tenant id of multi-byte characters), are widened to 512.
-- (scope, key) stays a legal InnoDB key: (512 + 255) * 4 bytes = 3068 <= 3072. A scope longer than 512 characters fails the write loudly
-- (data too long); nothing is truncated. MODIFY restates the column, so re-applying is harmless. Existing rows are untouched and the key is rebuilt in place
-- (plan the window for large tables). Apply after 0012: the last statement records the migration in the schema version table.
ALTER TABLE idempotency MODIFY `scope` VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;
ALTER TABLE jobs MODIFY idempotency_scope VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;
ALTER TABLE outbox MODIFY idempotency_scope VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0013_idempotency_scope_width');
