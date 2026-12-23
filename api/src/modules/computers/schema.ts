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
  // `generation` is the sandbox lease the job holds, so a tool call served by another process than
  // the one running the job still speaks for it.
  `CREATE TABLE IF NOT EXISTS lb_computer_runs (
    run_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL REFERENCES lb_computers(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL, app_id TEXT NOT NULL,
    generation INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready','claimed','done')),
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, last_seen_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_computer_runs_ready ON lb_computer_runs(computer_id, status)`,
]
