import { NOW } from '../../database/sql'

const CREATED = `TEXT NOT NULL DEFAULT (${NOW})`

// Who may use a project's published apps. A project without a row in lb_app_access predates
// member sign-in and stays public; new projects are created members-only.
export const membersSchema = [
  `CREATE TABLE IF NOT EXISTS lb_app_access (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('public', 'members')),
    app_token TEXT UNIQUE,
    updated_at ${CREATED})`,
  // An account for one project's apps, not a Lovbase account: the owner hands out a username and
  // password, and the member never sees Lovbase.
  `CREATE TABLE IF NOT EXISTS lb_app_members (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
    password_hash TEXT NOT NULL,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    last_login_at TEXT,
    created_at ${CREATED},
    UNIQUE (project_id, username))`,
  // Only a hash of each session token is kept: a copy of this table signs nobody in.
  `CREATE TABLE IF NOT EXISTS lb_app_sessions (
    token_hash TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES lb_app_members(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at ${CREATED})`,
  `CREATE INDEX IF NOT EXISTS lb_app_sessions_member ON lb_app_sessions(member_id)`,
]
