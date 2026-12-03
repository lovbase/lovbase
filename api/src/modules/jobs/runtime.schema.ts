// Tables of the job runtime (job-queue.service.ts). Times are epoch milliseconds.
export const runtimeSchema = [
  /** A job that is executing says so every few seconds; one that stops saying so has died. */
  `CREATE TABLE IF NOT EXISTS lb_job_heartbeats (
    job_id TEXT PRIMARY KEY REFERENCES lb_jobs(id) ON DELETE CASCADE,
    worker_id TEXT NOT NULL, at INTEGER NOT NULL)`,
  /** Work due at a later time (releasing a warm container), at most one per key. */
  `CREATE TABLE IF NOT EXISTS lb_scheduled (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL,
    run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS lb_scheduled_due ON lb_scheduled(run_at)`,
]
