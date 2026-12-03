export const skillsSchema = [
  `CREATE TABLE IF NOT EXISTS lb_project_skills (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(project_id, name)
  )`,
  // `enabled_ids` is a JSON array of skill ids.
  `CREATE TABLE IF NOT EXISTS lb_project_skill_preferences (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    enabled_ids TEXT NOT NULL,
    PRIMARY KEY(user_id, project_id)
  )`,
]
