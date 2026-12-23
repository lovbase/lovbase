const NOW_DEFAULT = `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

/** Computers a user has connected, the one-time codes that connect them, and the turns handed to them. */
export const computersSchema = [
  `CREATE TABLE IF NOT EXISTS lb_computers (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    name TEXT NOT NULL, agent TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, last_seen_at TEXT, revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_computers_user ON lb_computers(user_id)`,
  `CREATE TABLE IF NOT EXISTS lb_computer_codes (
    code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lb_computer_runs (
    run_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL REFERENCES lb_computers(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL, app_id TEXT NOT NULL,
    generation INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready','claimed','done')),
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, last_seen_at TEXT
  )`,
  // `generation` was the container lease of a turn; these turns no longer use a container.
  // `stopping` asks the connector to save what there is and finish. `source_version` is the version
  // of the app's source its folder is known to hold.
  `ALTER TABLE lb_computer_runs ADD COLUMN stopping INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE lb_computer_runs ADD COLUMN source_version INTEGER`,
  `CREATE INDEX IF NOT EXISTS lb_computer_runs_ready ON lb_computer_runs(computer_id, status)`,
]
