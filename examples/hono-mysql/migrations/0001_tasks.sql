-- One statement per line: the migrate runner splits the file on lines, as the D1 example does.
CREATE TABLE IF NOT EXISTS tasks (id VARCHAR(128) PRIMARY KEY, tenant_id VARCHAR(128) NOT NULL, owner_id VARCHAR(128) NOT NULL, title VARCHAR(255) NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE, version INT NOT NULL);
CREATE INDEX tasks_tenant_owner_idx ON tasks (tenant_id, owner_id);
