-- Per-repository compute settings (docs/v2-plan.md section 5). Repository rows are keyed by
-- organization and full name; nothing wrote them before this migration, so the unique index
-- cannot meet duplicates.
ALTER TABLE repo ADD COLUMN compute_mode TEXT NOT NULL DEFAULT 'ci' CHECK (compute_mode IN ('ci', 'codespace'));
ALTER TABLE repo ADD COLUMN allow_verify_command INTEGER NOT NULL DEFAULT 1;
ALTER TABLE repo ADD COLUMN supports_verify_command INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repo ADD COLUMN codespace_machine TEXT NOT NULL DEFAULT 'basicLinux32gb';
ALTER TABLE repo ADD COLUMN codespace_idle_minutes INTEGER NOT NULL DEFAULT 5;
ALTER TABLE repo ADD COLUMN codespace_retention_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE repo ADD COLUMN codespace_daily_hours_cap INTEGER NOT NULL DEFAULT 8;

CREATE UNIQUE INDEX IF NOT EXISTS repo_org_full_name_uidx ON repo (organization_id, full_name);

-- One pooled Codespace per (user, repo), mirrored here so list views never wake a Durable Object.
CREATE TABLE IF NOT EXISTS repo_runner (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  repo_full_name TEXT NOT NULL,
  codespace_name TEXT,
  machine TEXT NOT NULL DEFAULT 'basicLinux32gb',
  state TEXT NOT NULL DEFAULT 'not_created' CHECK (state IN ('not_created', 'starting', 'running', 'stopped', 'deleted')),
  github_url TEXT,
  last_active_at INTEGER,
  seconds_used_today INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS repo_runner_org_user_repo_uidx
  ON repo_runner (organization_id, user_id, repo_full_name);

CREATE INDEX IF NOT EXISTS verify_run_workspace_created_idx ON verify_run (workspace_id, created_at);
