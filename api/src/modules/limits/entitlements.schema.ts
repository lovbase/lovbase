import { NOW } from '../../database/sql'

// Metering and storage accounting. The columns these modules use on core tables (lb_credits'
// wallet_debit and idempotency_key, lb_jobs.priority) are declared in database/schema.service.ts.
const CREATED = `TEXT NOT NULL DEFAULT (${NOW})`

export const entitlementsSchema = [
  `CREATE TABLE IF NOT EXISTS lb_generation_runs (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES lb_apps(id) ON DELETE CASCADE,
    parent_run_id TEXT,
    model TEXT NOT NULL, tier TEXT NOT NULL, byok INTEGER NOT NULL CHECK (byok IN (0,1)), status TEXT NOT NULL DEFAULT 'running',
    container_ms INTEGER, container_credits INTEGER, container_cost REAL,
    created_at ${CREATED}, finished_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS lb_generation_parent ON lb_generation_runs(parent_run_id) WHERE parent_run_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS lb_storage_files (
    key TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE CASCADE,
    category TEXT NOT NULL, bytes INTEGER NOT NULL CHECK (bytes >= 0), updated_at ${CREATED})`,
  `CREATE INDEX IF NOT EXISTS lb_storage_owner ON lb_storage_files(user_id)`,
  `CREATE TABLE IF NOT EXISTS lb_storage_reservations (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE CASCADE, category TEXT NOT NULL,
    bytes INTEGER NOT NULL, delta INTEGER NOT NULL, expires_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lb_publish_reservations (
    app_id TEXT PRIMARY KEY REFERENCES lb_apps(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, expires_at TEXT NOT NULL)`,
  // One row per model request: `usage` and `pricing` are JSON text.
  `CREATE TABLE IF NOT EXISTS lb_model_requests (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    model TEXT NOT NULL, byok INTEGER NOT NULL CHECK (byok IN (0,1)), kind TEXT NOT NULL DEFAULT 'build_app',
    usage TEXT, pricing TEXT, credits INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at ${CREATED})`,
  `CREATE INDEX IF NOT EXISTS lb_model_run ON lb_model_requests(run_id)`,
]
