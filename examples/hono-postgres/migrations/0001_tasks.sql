CREATE TABLE IF NOT EXISTS tasks (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  title text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  version integer NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_tenant_owner_idx ON tasks (tenant_id, owner_id);
