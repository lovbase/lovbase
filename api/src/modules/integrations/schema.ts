const NOW_DEFAULT = `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

/** Connections, Composio metering, Sheets imports and outbound MCP tables, run after the core tables. */
export const integrationSchema = [
  `CREATE TABLE IF NOT EXISTS lb_connections (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL UNIQUE, auth_config_id TEXT NOT NULL, label TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', callback_state TEXT UNIQUE, return_path TEXT NOT NULL,
    toolkit TEXT NOT NULL DEFAULT 'googlesheets', app_name TEXT NOT NULL DEFAULT 'Google Sheets', logo TEXT,
    auth_scheme TEXT NOT NULL DEFAULT 'OAUTH2', identity TEXT, identity_id TEXT,
    synced_at TEXT, connected_at TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_connections_user ON lb_connections(user_id)`,
  `CREATE TABLE IF NOT EXISTS lb_composio_usage_events (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('tool_call','trigger','connection')),
    toolkit TEXT,
    tool_slug TEXT,
    operation TEXT,
    external_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    occurred_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    metadata TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS lb_composio_usage_period ON lb_composio_usage_events(kind, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS lb_composio_usage_user ON lb_composio_usage_events(user_id, occurred_at)`,
  `CREATE TABLE IF NOT EXISTS lb_composio_reconciliations (
    period_start TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    allocated_usd REAL NOT NULL DEFAULT 0,
    charged_credits INTEGER NOT NULL DEFAULT 0,
    provider_charge_usd REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    PRIMARY KEY(period_start, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS lb_connection_attempts (
    state TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES lb_connections(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL UNIQUE, return_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, consumed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_connection_attempts_connection ON lb_connection_attempts(connection_id)`,
  `CREATE TABLE IF NOT EXISTS lb_project_connection_accounts (
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES lb_connections(id) ON DELETE CASCADE,
    PRIMARY KEY(project_id, connection_id)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_project_connection_accounts_connection ON lb_project_connection_accounts(connection_id)`,
  `CREATE TABLE IF NOT EXISTS lb_project_connection_defaults (
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    toolkit TEXT NOT NULL, connection_id TEXT REFERENCES lb_connections(id) ON DELETE SET NULL,
    PRIMARY KEY(project_id, toolkit)
  )`,
  `CREATE TABLE IF NOT EXISTS lb_sheet_imports (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES lb_apps(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    connection_id TEXT REFERENCES lb_connections(id) ON DELETE SET NULL,
    source TEXT NOT NULL, snapshot TEXT NOT NULL, mapping TEXT NOT NULL, base_ir TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'preview', entity_id TEXT,
    job_id TEXT, created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, imported_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_sheet_imports_project ON lb_sheet_imports(project_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_registries (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    url TEXT NOT NULL, display_name TEXT NOT NULL, bearer_token_enc TEXT,
    state TEXT NOT NULL DEFAULT 'pending', last_synced_at TEXT, last_error TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    UNIQUE (user_id, url)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_registries_user ON lb_mcp_registries(user_id)`,
  // lease_owner/lease_until serialise connections to one server across processes (refresh-token
  // rotation), standing in for the row lock Postgres held while the remote session ran.
  `CREATE TABLE IF NOT EXISTS lb_mcp_servers (
    id TEXT PRIMARY KEY, registry_id TEXT REFERENCES lb_mcp_registries(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    remote_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, version TEXT,
    endpoint TEXT, transport TEXT NOT NULL DEFAULT 'streamable_http', metadata TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'unknown', last_synced_at TEXT,
    auth_type TEXT NOT NULL DEFAULT 'none', credentials_enc TEXT,
    account_enabled INTEGER NOT NULL DEFAULT 1 CHECK (account_enabled IN (0,1)), last_error TEXT,
    lease_owner TEXT, lease_until TEXT,
    UNIQUE (registry_id, remote_id)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_servers_registry ON lb_mcp_servers(registry_id)`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_servers_user ON lb_mcp_servers(user_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_mcp_direct_endpoint ON lb_mcp_servers(user_id, endpoint) WHERE registry_id IS NULL`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_oauth_sessions (
    state TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES lb_mcp_servers(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE CASCADE,
    return_path TEXT NOT NULL, verifier_enc TEXT, expires_at TEXT NOT NULL,
    consumed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_oauth_server ON lb_mcp_oauth_sessions(server_id)`,
  `CREATE TABLE IF NOT EXISTS lb_project_mcp_servers (
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES lb_mcp_servers(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)), allowed_tools TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    PRIMARY KEY (project_id, server_id)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_project_mcp_servers_server ON lb_project_mcp_servers(server_id)`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_approvals (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    run_id TEXT, tool_call_id TEXT, server_id TEXT NOT NULL REFERENCES lb_mcp_servers(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL, args TEXT NOT NULL, args_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}, decided_at TEXT, executed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_approvals_project ON lb_mcp_approvals(project_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_approvals_server ON lb_mcp_approvals(server_id)`,
  `CREATE TABLE IF NOT EXISTS lb_mcp_audit (
    id INTEGER PRIMARY KEY, user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE SET NULL, server_id TEXT,
    registry_id TEXT, tool_name TEXT, action TEXT NOT NULL, state TEXT NOT NULL,
    duration_ms INTEGER, result_bytes INTEGER, error TEXT, created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_mcp_audit_project ON lb_mcp_audit(project_id, created_at DESC)`,
]
