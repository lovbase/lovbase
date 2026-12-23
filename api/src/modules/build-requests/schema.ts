import { NOW } from '../../database/sql'

export const buildRequestsSchema = [
  `CREATE TABLE IF NOT EXISTS lb_build_requests (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    need TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','talking','building','paid','closed')),
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    updated_at TEXT NOT NULL DEFAULT (${NOW})
  )`,
  `CREATE INDEX IF NOT EXISTS lb_build_requests_created ON lb_build_requests(created_at DESC, id DESC)`,
]
