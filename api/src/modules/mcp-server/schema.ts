const NOW_DEFAULT = `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

/** Inbound MCP credentials are deliberately separate from outbound connector credentials. */
export const mcpServerSchema = [
  `CREATE TABLE IF NOT EXISTS lb_mcp_clients (
    id TEXT PRIMARY KEY, metadata TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_grants (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL REFERENCES lb_mcp_clients(id),
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, last_used_at TEXT, revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_grants_user ON lb_mcp_grants(user_id)`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_authorizations (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES lb_mcp_clients(id),
    params TEXT NOT NULL, user_id TEXT REFERENCES "user"(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL, consumed_at TEXT,
    code_hash TEXT UNIQUE, code_expires_at TEXT, grant_id TEXT REFERENCES lb_mcp_grants(id)
  )`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_tokens (
    hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES lb_mcp_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access','refresh')), expires_at TEXT NOT NULL,
    consumed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_tokens_grant ON lb_mcp_tokens(grant_id)`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_server_audit (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
    tool TEXT NOT NULL, project_id TEXT, app_id TEXT, task_id TEXT,
    ok INTEGER NOT NULL CHECK (ok IN (0,1)),
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,
]
