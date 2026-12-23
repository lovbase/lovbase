import { NOW } from '../../database/sql'

// What an account says about its team: one row per user, all of it optional. Read by the home page
// (what to suggest) and the agent (who it is building for).
export const teamProfileSchema = [
  `CREATE TABLE IF NOT EXISTS lb_team_profiles (
    workspace_id TEXT PRIMARY KEY REFERENCES lb_workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    kind TEXT,
    currency TEXT,
    about TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (${NOW}))`,
]
