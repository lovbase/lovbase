// Command idempotency lives in each project's own database (`_lovbase_requests`).
export const templateSchema = [
  `CREATE TABLE IF NOT EXISTS lb_template_instances (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    template_id TEXT NOT NULL, version INTEGER NOT NULL, locale TEXT NOT NULL,
    user_id TEXT NOT NULL, request_id TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
    UNIQUE(user_id,request_id)
  )`,
]
