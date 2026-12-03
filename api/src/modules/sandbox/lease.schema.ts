// Tables of the sandbox lease queue (sandbox-lease.service.ts). Times are epoch milliseconds.
export const leaseSchema = [
  `CREATE TABLE IF NOT EXISTS lb_sandbox_leases (
    app_id TEXT PRIMARY KEY, slot_id INTEGER NOT NULL UNIQUE, owner_job_id TEXT, generation INTEGER NOT NULL,
    state TEXT NOT NULL, lease_until INTEGER NOT NULL, warm_until INTEGER NOT NULL DEFAULT 0, composer_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS lb_sandbox_waiting (job_id TEXT PRIMARY KEY, score REAL NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lb_sandbox_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  /** Short-lived markers with an expiry (composer activity, keepalive throttle). */
  `CREATE TABLE IF NOT EXISTS lb_sandbox_marks (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
]
