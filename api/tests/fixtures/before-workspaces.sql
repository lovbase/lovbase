-- The platform database's schema on the last version before workspaces (2f8c38f), as SQLite kept it.
-- workspaces-migration.test.ts upgrades a database made from it. Statements end with a line ";".
CREATE TABLE "user" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    "emailVerified" INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "isAdmin" INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL DEFAULT 'free',
    plan_since TEXT,
    period_start TEXT,
    credits_bonus INTEGER NOT NULL DEFAULT 0,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    stripe_account_id TEXT,
    stripe_mode TEXT,
    stripe_paid_until TEXT,
    stripe_paid_start TEXT,
    stripe_status TEXT,
    stripe_interval TEXT,
    stripe_cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
    stripe_entitlement_revoked_at TEXT,
    credit_debt INTEGER NOT NULL DEFAULT 0 CHECK (credit_debt >= 0),
    paid_credit_locked INTEGER NOT NULL DEFAULT 0,
    wallet_lots_ready INTEGER NOT NULL DEFAULT 0
  , spend_limit INTEGER, stripe_renewed_at TEXT)
;
CREATE TABLE session (
    id TEXT PRIMARY KEY,
    "expiresAt" TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
  )
;
CREATE TABLE account (
    id TEXT PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TEXT,
    "refreshTokenExpiresAt" TEXT,
    scope TEXT,
    password TEXT,
    issuer TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE verification (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    "expiresAt" TEXT NOT NULL,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_folders (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    ir TEXT NOT NULL,
    ddl TEXT NOT NULL DEFAULT '',
    share_token TEXT UNIQUE,
    api_token TEXT UNIQUE,
    read_only INTEGER NOT NULL DEFAULT 0,
    folder_id TEXT REFERENCES lb_folders(id) ON DELETE SET NULL,
    starred INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_apps (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT 'Main app',
    slug TEXT,
    published_at TEXT,
    cover_at TEXT,
    snap_at TEXT,
    source_version INTEGER NOT NULL DEFAULT 0,
    snapshot_version INTEGER NOT NULL DEFAULT 0,
    runtime_state TEXT NOT NULL DEFAULT 'cold',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_log (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_chat (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    messages TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_events (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    type TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '/',
    referrer TEXT,
    country TEXT,
    device TEXT,
    visitor TEXT NOT NULL,
    duration_ms INTEGER
  )
;
CREATE TABLE lb_interest (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_credits (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT,
    kind TEXT NOT NULL,
    credits INTEGER NOT NULL,
    model TEXT,
    note TEXT,
    in_tokens INTEGER NOT NULL DEFAULT 0,
    out_tokens INTEGER NOT NULL DEFAULT 0,
    container_ms INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    byok INTEGER NOT NULL DEFAULT 0,
    wallet_debit INTEGER,
    idempotency_key TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  , overage_credits INTEGER NOT NULL DEFAULT 0)
;
CREATE TABLE lb_credit_grants (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    credits INTEGER NOT NULL,
    source TEXT NOT NULL,
    amount_usd REAL NOT NULL DEFAULT 0,
    ref TEXT,
    note TEXT,
    stripe_payment_intent_id TEXT,
    stripe_charge_id TEXT,
    stripe_account_id TEXT,
    stripe_mode TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_app_files (
    app_id TEXT PRIMARY KEY,
    files TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_app_file_parts (
    app_id TEXT NOT NULL,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (app_id, path, seq)
  )
;
CREATE TABLE lb_runs (
    project_id TEXT PRIMARY KEY,
    id TEXT,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    finished_at TEXT,
    progress TEXT,
    touched_at TEXT
  )
;
CREATE TABLE lb_jobs (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES lb_apps(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    input TEXT NOT NULL,
    result TEXT,
    priority INTEGER NOT NULL DEFAULT 2,
    attempt INTEGER NOT NULL DEFAULT 0,
    worker_id TEXT,
    error TEXT,
    cancel_requested_at TEXT,
    enqueued_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    notification_read_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_user_settings (
    user_id TEXT PRIMARY KEY,
    llm_base_url TEXT,
    llm_api_key_enc TEXT,
    llm_model TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_billing_sync (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_billing_control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
    storage_ready INTEGER NOT NULL DEFAULT 0 CHECK (storage_ready IN (0,1))
  )
;
CREATE TABLE lb_billing_migrations (
    user_id TEXT NOT NULL REFERENCES "user"(id), migration TEXT NOT NULL,
    before_state TEXT NOT NULL, report TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (user_id, migration)
  )
;
CREATE TABLE lb_billing_events (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_checkout_sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, target TEXT NOT NULL, yearly INTEGER NOT NULL DEFAULT 0 CHECK (yearly IN (0,1)),
    status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_billing_leases (key TEXT PRIMARY KEY, owner TEXT NOT NULL, until TEXT NOT NULL)
;
CREATE TABLE lb_overage (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    period_start TEXT NOT NULL, period_end TEXT NOT NULL,
    credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','billing','invoiced','paid','failed','waived')),
    stripe_invoice_id TEXT, stripe_item_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY (user_id, period_start)
  )
;
CREATE TABLE lb_usage_alerts (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, period_start TEXT NOT NULL,
    level TEXT NOT NULL, sent_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY (user_id, period_start, level)
  )
;
CREATE TABLE lb_template_instances (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    template_id TEXT NOT NULL, version INTEGER NOT NULL, locale TEXT NOT NULL,
    user_id TEXT NOT NULL, request_id TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)), seed_revision INTEGER,
    UNIQUE(user_id,request_id)
  )
;
CREATE TABLE lb_template_categories (
    id TEXT PRIMARY KEY, name_zh TEXT NOT NULL, name_en TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_community_templates (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE SET NULL,
    app_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    category_id TEXT REFERENCES lb_template_categories(id) ON DELETE SET NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    ir TEXT NOT NULL, files TEXT NOT NULL, cover_url TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    featured INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0,1)),
    review_note TEXT, reviewed_by TEXT, reviewed_at TEXT,
    uses INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  , ddl TEXT)
;
CREATE TABLE lb_community_template_parts (
    template_id TEXT NOT NULL,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (template_id, path, seq)
  )
;
CREATE TABLE lb_community_template_uses (
    user_id TEXT NOT NULL, request_id TEXT NOT NULL,
    template_id TEXT NOT NULL REFERENCES lb_community_templates(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(user_id, request_id)
  )
;
CREATE TABLE lb_project_skills (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(project_id, name)
  )
;
CREATE TABLE lb_project_skill_preferences (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    enabled_ids TEXT NOT NULL,
    PRIMARY KEY(user_id, project_id)
  )
;
CREATE TABLE lb_connections (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL UNIQUE, auth_config_id TEXT NOT NULL, label TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', callback_state TEXT UNIQUE, return_path TEXT NOT NULL,
    toolkit TEXT NOT NULL DEFAULT 'googlesheets', app_name TEXT NOT NULL DEFAULT 'Google Sheets', logo TEXT,
    auth_scheme TEXT NOT NULL DEFAULT 'OAUTH2', identity TEXT, identity_id TEXT,
    synced_at TEXT, connected_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_composio_usage_events (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('tool_call','trigger','connection')),
    toolkit TEXT,
    tool_slug TEXT,
    operation TEXT,
    external_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    metadata TEXT NOT NULL DEFAULT '{}'
  )
;
CREATE TABLE lb_composio_reconciliations (
    period_start TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    allocated_usd REAL NOT NULL DEFAULT 0,
    charged_credits INTEGER NOT NULL DEFAULT 0,
    provider_charge_usd REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(period_start, user_id)
  )
;
CREATE TABLE lb_connection_attempts (
    state TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES lb_connections(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL UNIQUE, return_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), consumed_at TEXT
  )
;
CREATE TABLE lb_project_connection_accounts (
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES lb_connections(id) ON DELETE CASCADE,
    PRIMARY KEY(project_id, connection_id)
  )
;
CREATE TABLE lb_project_connection_defaults (
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    toolkit TEXT NOT NULL, connection_id TEXT REFERENCES lb_connections(id) ON DELETE SET NULL,
    PRIMARY KEY(project_id, toolkit)
  )
;
CREATE TABLE lb_sheet_imports (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES lb_apps(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    connection_id TEXT REFERENCES lb_connections(id) ON DELETE SET NULL,
    source TEXT NOT NULL, snapshot TEXT NOT NULL, mapping TEXT NOT NULL, base_ir TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'preview', entity_id TEXT,
    job_id TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), imported_at TEXT
  )
;
CREATE TABLE lb_mcp_registries (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    url TEXT NOT NULL, display_name TEXT NOT NULL, bearer_token_enc TEXT,
    state TEXT NOT NULL DEFAULT 'pending', last_synced_at TEXT, last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (user_id, url)
  )
;
CREATE TABLE lb_mcp_servers (
    id TEXT PRIMARY KEY, registry_id TEXT REFERENCES lb_mcp_registries(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    remote_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, version TEXT,
    endpoint TEXT, transport TEXT NOT NULL DEFAULT 'streamable_http', metadata TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'unknown', last_synced_at TEXT,
    auth_type TEXT NOT NULL DEFAULT 'none', credentials_enc TEXT,
    account_enabled INTEGER NOT NULL DEFAULT 1 CHECK (account_enabled IN (0,1)), last_error TEXT,
    lease_owner TEXT, lease_until TEXT,
    UNIQUE (registry_id, remote_id)
  )
;
CREATE TABLE lb_mcp_oauth_sessions (
    state TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES lb_mcp_servers(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE CASCADE,
    return_path TEXT NOT NULL, verifier_enc TEXT, expires_at TEXT NOT NULL,
    consumed_at TEXT
  )
;
CREATE TABLE lb_project_mcp_servers (
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES lb_mcp_servers(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)), allowed_tools TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (project_id, server_id)
  )
;
CREATE TABLE lb_mcp_approvals (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    run_id TEXT, tool_call_id TEXT, server_id TEXT NOT NULL REFERENCES lb_mcp_servers(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL, args TEXT NOT NULL, args_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), decided_at TEXT, executed_at TEXT
  )
;
CREATE TABLE lb_mcp_audit (
    id INTEGER PRIMARY KEY, user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE SET NULL, server_id TEXT,
    registry_id TEXT, tool_name TEXT, action TEXT NOT NULL, state TEXT NOT NULL,
    duration_ms INTEGER, result_bytes INTEGER, error TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_mcp_clients (
    id TEXT PRIMARY KEY, metadata TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_mcp_grants (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL REFERENCES lb_mcp_clients(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), last_used_at TEXT, revoked_at TEXT
  )
;
CREATE TABLE lb_mcp_authorizations (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES lb_mcp_clients(id),
    params TEXT NOT NULL, user_id TEXT REFERENCES "user"(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL, consumed_at TEXT,
    code_hash TEXT UNIQUE, code_expires_at TEXT, grant_id TEXT REFERENCES lb_mcp_grants(id)
  )
;
CREATE TABLE lb_mcp_tokens (
    hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES lb_mcp_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access','refresh')), expires_at TEXT NOT NULL,
    consumed_at TEXT
  )
;
CREATE TABLE lb_mcp_server_audit (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
    tool TEXT NOT NULL, project_id TEXT, app_id TEXT, task_id TEXT,
    ok INTEGER NOT NULL CHECK (ok IN (0,1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_computers (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    name TEXT NOT NULL, agent TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), last_seen_at TEXT, revoked_at TEXT
  )
;
CREATE TABLE lb_computer_codes (
    code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  )
;
CREATE TABLE lb_computer_runs (
    run_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL REFERENCES lb_computers(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL, app_id TEXT NOT NULL,
    generation INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready','claimed','done')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), last_seen_at TEXT
  )
;
CREATE TABLE lb_generation_runs (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL REFERENCES lb_apps(id) ON DELETE CASCADE,
    parent_run_id TEXT,
    model TEXT NOT NULL, tier TEXT NOT NULL, byok INTEGER NOT NULL CHECK (byok IN (0,1)), status TEXT NOT NULL DEFAULT 'running',
    container_ms INTEGER, container_credits INTEGER, container_cost REAL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), finished_at TEXT)
;
CREATE TABLE lb_storage_files (
    key TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE CASCADE,
    category TEXT NOT NULL, bytes INTEGER NOT NULL CHECK (bytes >= 0), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))
;
CREATE TABLE lb_storage_reservations (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE CASCADE, category TEXT NOT NULL,
    bytes INTEGER NOT NULL, delta INTEGER NOT NULL, expires_at TEXT NOT NULL)
;
CREATE TABLE lb_publish_reservations (
    app_id TEXT PRIMARY KEY REFERENCES lb_apps(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, expires_at TEXT NOT NULL)
;
CREATE TABLE lb_model_requests (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    model TEXT NOT NULL, byok INTEGER NOT NULL CHECK (byok IN (0,1)), kind TEXT NOT NULL DEFAULT 'build_app',
    usage TEXT, pricing TEXT, credits INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), raw_credits REAL)
;
CREATE TABLE lb_free_spend (period TEXT PRIMARY KEY, cost_usd REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))
;
CREATE TABLE lb_data_usage (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, period TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0, rows_read INTEGER NOT NULL DEFAULT 0, rows_written INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), billed_credits INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, period))
;
CREATE TABLE lb_storage_usage (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, period TEXT NOT NULL,
    mb_days REAL NOT NULL DEFAULT 0, sampled_on TEXT NOT NULL, billed_credits INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY (user_id, period))
;
CREATE TABLE lb_wallet_lots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
    grant_id INTEGER UNIQUE REFERENCES lb_credit_grants(id), source TEXT NOT NULL,
    credits INTEGER NOT NULL CHECK (credits >= 0), remaining INTEGER NOT NULL CHECK (remaining >= 0),
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed >= 0), revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked >= 0),
    debt_settled INTEGER NOT NULL DEFAULT 0 CHECK (debt_settled >= 0), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK (credits = remaining + consumed + revoked + debt_settled)
  )
;
CREATE TABLE lb_wallet_spends (
    entry_key TEXT NOT NULL, lot_id INTEGER NOT NULL REFERENCES lb_wallet_lots(id),
    credits INTEGER NOT NULL CHECK (credits > 0), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY (entry_key, lot_id)
  )
;
CREATE TABLE lb_billing_refunds (
    stripe_refund_id TEXT PRIMARY KEY, stripe_charge_id TEXT NOT NULL, stripe_payment_intent_id TEXT,
    stripe_account_id TEXT NOT NULL, stripe_mode TEXT NOT NULL, user_id TEXT,
    amount_cents INTEGER NOT NULL, original_amount_cents INTEGER NOT NULL,
    cumulative_refunded_cents INTEGER NOT NULL, status TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_credit_reversals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
    refund_id TEXT NOT NULL REFERENCES lb_billing_refunds(stripe_refund_id),
    grant_id INTEGER NOT NULL REFERENCES lb_credit_grants(id),
    granted_credits INTEGER NOT NULL, target_credits INTEGER NOT NULL,
    revoked_unused_credits INTEGER NOT NULL CHECK (revoked_unused_credits >= 0),
    used_credits INTEGER NOT NULL CHECK (used_credits >= 0), debt_credits INTEGER NOT NULL CHECK (debt_credits >= 0),
    status TEXT NOT NULL DEFAULT 'complete', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (grant_id, target_credits)
  )
;
CREATE TABLE lb_credit_debt_entries (
    entry_key TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta INTEGER NOT NULL,
    reversal_id INTEGER REFERENCES lb_credit_reversals(id), grant_id INTEGER REFERENCES lb_credit_grants(id),
    actor TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_subscription_revocations (
    subscription_id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    invoice_id TEXT, charge_id TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_billing_actions (
    action_key TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT,
    payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0, available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), lease_until TEXT,
    review_reason TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_billing_admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, action_key TEXT NOT NULL, actor TEXT NOT NULL, operation TEXT NOT NULL,
    reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('suggestion','bug','other')),
    message TEXT NOT NULL,
    page TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','reviewing','resolved')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
;
CREATE TABLE lb_feedback_images (
    feedback_id TEXT NOT NULL REFERENCES lb_feedback(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, name TEXT NOT NULL, content_type TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (feedback_id, position)
  )
;
CREATE TABLE lb_sandbox_leases (
    app_id TEXT PRIMARY KEY, slot_id INTEGER NOT NULL UNIQUE, owner_job_id TEXT, generation INTEGER NOT NULL,
    state TEXT NOT NULL, lease_until INTEGER NOT NULL, warm_until INTEGER NOT NULL DEFAULT 0, composer_at INTEGER)
;
CREATE TABLE lb_sandbox_waiting (job_id TEXT PRIMARY KEY, score REAL NOT NULL)
;
CREATE TABLE lb_sandbox_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)
;
CREATE TABLE lb_sandbox_marks (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)
;
CREATE TABLE lb_job_heartbeats (
    job_id TEXT PRIMARY KEY REFERENCES lb_jobs(id) ON DELETE CASCADE,
    worker_id TEXT NOT NULL, at INTEGER NOT NULL)
;
CREATE TABLE lb_scheduled (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL,
    run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)
;
CREATE TABLE lb_app_access (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('public', 'members')),
    app_token TEXT UNIQUE,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))
;
CREATE TABLE lb_app_members (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
    password_hash TEXT NOT NULL,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    last_login_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (project_id, username))
;
CREATE TABLE lb_app_sessions (
    token_hash TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES lb_app_members(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))
;
CREATE TABLE lb_team_profiles (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    kind TEXT,
    currency TEXT,
    about TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))
;
CREATE INDEX "session_userId_idx" ON session("userId")
;
CREATE INDEX "account_userId_idx" ON account("userId")
;
CREATE INDEX verification_identifier_idx ON verification(identifier)
;
CREATE INDEX lb_projects_owner ON lb_projects(owner_id)
;
CREATE INDEX lb_apps_project ON lb_apps(project_id, created_at)
;
CREATE UNIQUE INDEX lb_apps_slug ON lb_apps(slug) WHERE slug IS NOT NULL
;
CREATE INDEX lb_log_project ON lb_log(project_id, id)
;
CREATE INDEX lb_events_project_ts ON lb_events(project_id, ts)
;
CREATE INDEX lb_interest_seen ON lb_interest(created_at DESC)
;
CREATE INDEX lb_credits_user_ts ON lb_credits(user_id, created_at DESC)
;
CREATE UNIQUE INDEX lb_credit_idempotency ON lb_credits(idempotency_key) WHERE idempotency_key IS NOT NULL
;
CREATE INDEX lb_credit_grants_user_ts ON lb_credit_grants(user_id, created_at DESC)
;
CREATE UNIQUE INDEX lb_credit_grants_ref ON lb_credit_grants(ref) WHERE ref IS NOT NULL
;
CREATE UNIQUE INDEX lb_jobs_active_project
    ON lb_jobs(project_id)
    WHERE status IN ('queued','waiting_capacity','starting','running','finalizing')
;
CREATE INDEX lb_jobs_reconcile
    ON lb_jobs(created_at) WHERE status = 'queued' AND enqueued_at IS NULL
;
CREATE INDEX lb_jobs_user_active
    ON lb_jobs(user_id, created_at)
    WHERE status IN ('queued','waiting_capacity','starting','running','finalizing')
;
CREATE INDEX lb_jobs_notifications ON lb_jobs(user_id, finished_at DESC)
    WHERE notification_read_at IS NULL AND result ->> 'notification' IS NOT NULL
;
CREATE INDEX lb_push_subscriptions_user ON lb_push_subscriptions(user_id) WHERE enabled = 1
;
CREATE UNIQUE INDEX lb_stripe_customer ON "user"(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL
;
CREATE INDEX lb_checkout_user ON lb_checkout_sessions(user_id, created_at DESC)
;
CREATE INDEX lb_overage_status ON lb_overage(status, period_end)
;
CREATE INDEX lb_overage_invoice ON lb_overage(stripe_invoice_id) WHERE stripe_invoice_id IS NOT NULL
;
CREATE INDEX lb_community_templates_listing ON lb_community_templates(status, featured DESC, uses DESC)
;
CREATE INDEX lb_connections_user ON lb_connections(user_id)
;
CREATE INDEX lb_composio_usage_period ON lb_composio_usage_events(kind, occurred_at)
;
CREATE INDEX lb_composio_usage_user ON lb_composio_usage_events(user_id, occurred_at)
;
CREATE INDEX lb_connection_attempts_connection ON lb_connection_attempts(connection_id)
;
CREATE INDEX lb_project_connection_accounts_connection ON lb_project_connection_accounts(connection_id)
;
CREATE INDEX lb_sheet_imports_project ON lb_sheet_imports(project_id, created_at DESC)
;
CREATE INDEX lb_mcp_registries_user ON lb_mcp_registries(user_id)
;
CREATE INDEX lb_mcp_servers_registry ON lb_mcp_servers(registry_id)
;
CREATE INDEX lb_mcp_servers_user ON lb_mcp_servers(user_id)
;
CREATE UNIQUE INDEX lb_mcp_direct_endpoint ON lb_mcp_servers(user_id, endpoint) WHERE registry_id IS NULL
;
CREATE INDEX lb_mcp_oauth_server ON lb_mcp_oauth_sessions(server_id)
;
CREATE INDEX lb_project_mcp_servers_server ON lb_project_mcp_servers(server_id)
;
CREATE INDEX lb_mcp_approvals_project ON lb_mcp_approvals(project_id, created_at DESC)
;
CREATE INDEX lb_mcp_approvals_server ON lb_mcp_approvals(server_id)
;
CREATE INDEX lb_mcp_audit_project ON lb_mcp_audit(project_id, created_at DESC)
;
CREATE INDEX lb_mcp_grants_user ON lb_mcp_grants(user_id)
;
CREATE INDEX lb_mcp_tokens_grant ON lb_mcp_tokens(grant_id)
;
CREATE INDEX lb_computers_user ON lb_computers(user_id)
;
CREATE INDEX lb_computer_runs_ready ON lb_computer_runs(computer_id, status)
;
CREATE INDEX lb_generation_parent ON lb_generation_runs(parent_run_id) WHERE parent_run_id IS NOT NULL
;
CREATE INDEX lb_storage_owner ON lb_storage_files(user_id)
;
CREATE INDEX lb_model_run ON lb_model_requests(run_id)
;
CREATE UNIQUE INDEX lb_grant_charge ON lb_credit_grants(stripe_charge_id) WHERE stripe_charge_id IS NOT NULL
;
CREATE UNIQUE INDEX lb_grant_pi ON lb_credit_grants(stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL
;
CREATE INDEX lb_wallet_fifo ON lb_wallet_lots(user_id, created_at, id)
;
CREATE INDEX lb_billing_action_pending ON lb_billing_actions(status, available_at)
;
CREATE INDEX lb_feedback_created ON lb_feedback(created_at DESC, id DESC)
;
CREATE INDEX lb_feedback_user ON lb_feedback(user_id, created_at DESC)
;
CREATE INDEX lb_scheduled_due ON lb_scheduled(run_at)
;
CREATE INDEX lb_app_sessions_member ON lb_app_sessions(member_id)
;
CREATE TRIGGER lb_app_files_parts_gc AFTER DELETE ON lb_app_files
   BEGIN DELETE FROM lb_app_file_parts WHERE app_id = old.app_id; END
;
CREATE TRIGGER lb_community_templates_parts_gc AFTER DELETE ON lb_community_templates
   BEGIN DELETE FROM lb_community_template_parts WHERE template_id = old.id; END
;
