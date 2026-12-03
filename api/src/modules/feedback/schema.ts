import { NOW } from '../../database/sql'

export const feedbackSchema = [
  `CREATE TABLE IF NOT EXISTS lb_feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('suggestion','bug','other')),
    message TEXT NOT NULL,
    page TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','reviewing','resolved')),
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    updated_at TEXT NOT NULL DEFAULT (${NOW})
  )`,
  `CREATE INDEX IF NOT EXISTS lb_feedback_created ON lb_feedback(created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS lb_feedback_user ON lb_feedback(user_id, created_at DESC)`,
  // Small, bounded screenshots stay with their report, including on installations without a bucket.
  `CREATE TABLE IF NOT EXISTS lb_feedback_images (
    feedback_id TEXT NOT NULL REFERENCES lb_feedback(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, name TEXT NOT NULL, content_type TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (feedback_id, position)
  )`,
]
