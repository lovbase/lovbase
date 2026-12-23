import { entitlementsSchema } from '../modules/limits/entitlements.schema'
import { computersSchema } from '../modules/computers/schema'
import { Injectable, type OnModuleInit } from '../di'
import { Logger } from '../common/logger'
import { templateSchema } from '../modules/templates/schema'
import { skillsSchema } from '../modules/agent/skills.schema'
import { billingSchema, refundWalletSchema } from '../modules/billing/billing.schema'
import { InjectPool, type Pool } from './pool.provider'
import { once } from './once'
import { NOW } from './sql'
import { feedbackSchema } from '../modules/feedback/schema'
import { buildRequestsSchema } from '../modules/build-requests/schema'
import { runtimeSchema } from '../modules/jobs/runtime.schema'
import { leaseSchema } from '../modules/sandbox/lease.schema'
import { teamProfileSchema } from '../modules/accounts/team-profile.schema'
import { toWorkspacesAfter, toWorkspacesBefore, workspaceSchema } from '../modules/workspaces/schema'
import { membersSchema } from '../modules/members/members.schema'

// Column shapes for the platform database's SQLite dialect (see docs/platform-sqlite.md):
// timestamps are ISO-8601 UTC text in one fixed shape, booleans are 0/1, JSON is text.
const CREATED = `TEXT NOT NULL DEFAULT (${NOW})`
const FALSE = `INTEGER NOT NULL DEFAULT 0`
const TRUE = `INTEGER NOT NULL DEFAULT 1`

/** A short, stable hash of the schema's statements (FNV-1a). */
function fingerprint(statements: string[]) {
  let h = 0x811c9dc5
  for (const ch of statements.join('\n;\n')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0 }
  return `${statements.length}-${h.toString(16)}`
}

/**
 * Creates every table the platform needs, plus Better Auth's own (it ships no runtime migrator).
 * Idempotent on every boot: each statement is `IF NOT EXISTS`, and each table is written with its
 * final columns — columns on these core tables live here, not in a module's ALTER.
 */
@Injectable()
export class SchemaService implements OnModuleInit {
  private readonly log = new Logger('schema')
  private done = false

  constructor(@InjectPool() private readonly pool: Pool) {}

  /** Best effort at boot; a database that is still starting up must not crash the process. */
  async onModuleInit() {
    try { await this.ready() } catch (err) {
      this.log.warn(`schema init deferred: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Awaited by every service before its first query. Once it has succeeded it costs nothing.
   *
   * Only the outcome is kept, never the promise: in a Worker a promise belongs to the request that
   * started it, and if that visitor leaves it never settles, taking every request that waits on
   * it down too. Callers that overlap each ask, and the database does the work once.
   */
  async ready(): Promise<void> {
    if (this.done) return
    const { statements, version } = schema()
    // An unchanged schema costs this one query. A changed one is sent whole and applied in a
    // single call (PlatformServer.migrate).
    const current = await this.pool.query(`SELECT value FROM lb_schema_version WHERE id = 1`)
      .then((r) => r.rows[0]?.value as string | undefined, () => undefined)
    if (current !== version) {
      await this.pool.migrate(version, statements)
      if (!this.done) this.log.log('schema ready')
    }
    this.done = true
  }
}

/** The core tables, in dependency order. One statement per entry. */
const CORE: string[] = [
  // Better Auth's own tables. It has no runtime migrator, so a fresh database would otherwise
  // fail on the first request; these match what the installed version expects (camelCase
  // columns). Better Auth's SQLite mode writes dates as ISO text and booleans as 0/1.
  // Account-level fields (admin flag, plan, billing period, Stripe linkage, wallet state) sit on
  // the same user row.
  `CREATE TABLE IF NOT EXISTS "user" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    "emailVerified" ${FALSE},
    image TEXT,
    "createdAt" ${CREATED},
    "updatedAt" ${CREATED},
    "isAdmin" ${FALSE}
  )`,
  `CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    "expiresAt" TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    "createdAt" ${CREATED},
    "updatedAt" ${CREATED},
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS "session_userId_idx" ON session("userId")`,
  `CREATE TABLE IF NOT EXISTS account (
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
    "createdAt" ${CREATED},
    "updatedAt" ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS "account_userId_idx" ON account("userId")`,
  `CREATE TABLE IF NOT EXISTS verification (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    "expiresAt" TEXT NOT NULL,
    "createdAt" ${CREATED},
    "updatedAt" ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS verification_identifier_idx ON verification(identifier)`,

  ...workspaceSchema,

  // One level of folders per workspace; a project sits in at most one folder.
  `CREATE TABLE IF NOT EXISTS lb_folders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at ${CREATED}
  )`,
  // `ddl` is the project database's DDL as last read back from it; `ir` is its entity view. Both
  // are a cache of what the project's own SQLite database contains (see ProjectDataService.refresh).
  `CREATE TABLE IF NOT EXISTS lb_projects (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    created_by TEXT,
    name TEXT NOT NULL DEFAULT '',
    ir TEXT NOT NULL,
    ddl TEXT NOT NULL DEFAULT '',
    share_token TEXT UNIQUE,
    api_token TEXT UNIQUE,
    read_only ${FALSE},
    folder_id TEXT REFERENCES lb_folders(id) ON DELETE SET NULL,
    starred ${FALSE},
    created_at ${CREATED},
    updated_at ${CREATED}
  )`,
  // Who in the workspace made it. Not a reference: the project outlives their account.
  `ALTER TABLE lb_projects ADD COLUMN created_by TEXT`,
  `CREATE INDEX IF NOT EXISTS lb_projects_owner ON lb_projects(workspace_id)`,
  // A workspace (project) owns the data; it can have many apps (frontends), each with its own sandbox.
  // Published apps get a stable subdomain (`slug`); the preview host changes whenever a container
  // is recreated. `cover_at` is when a cover was last photographed — distinct from published_at:
  // publishing triggers a photograph, but the photograph can fail. `snap_at` is when a built copy
  // was last put in object storage; it doubles as the cache version in the URL, so a rebuilt
  // snapshot is never served from a stale cache.
  `CREATE TABLE IF NOT EXISTS lb_apps (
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
    created_at ${CREATED},
    updated_at ${CREATED}
  )`,
  // Set when the source was changed without the app's container, so what a container still running
  // (or a kept volume) holds is older than what is saved. See SandboxService.restoreIfFresh.
  `ALTER TABLE lb_apps ADD COLUMN container_stale INTEGER NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS lb_apps_project ON lb_apps(project_id, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_apps_slug ON lb_apps(slug) WHERE slug IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS lb_log (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES lb_projects(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_log_project ON lb_log(project_id, id)`,
  `CREATE TABLE IF NOT EXISTS lb_chat (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    messages TEXT NOT NULL,
    updated_at ${CREATED}
  )`,
  // Product analytics for generated apps: one row per event, visitor id is a daily-rotating hash.
  `CREATE TABLE IF NOT EXISTS lb_events (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    ts ${CREATED},
    type TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '/',
    referrer TEXT,
    country TEXT,
    device TEXT,
    visitor TEXT NOT NULL,
    duration_ms INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS lb_events_project_ts ON lb_events(project_id, ts)`,
  // Who reached for a paid thing while payments were off. Its own table rather than a line in
  // some project's activity log: this is the evidence the price is worth anything, and it has
  // to be readable on its own — and loggable for someone who has not made a project yet.
  `CREATE TABLE IF NOT EXISTS lb_interest (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    created_at ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_interest_seen ON lb_interest(created_at DESC)`,
  // A global key/value settings table for admins.
  `CREATE TABLE IF NOT EXISTS lb_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at ${CREATED}
  )`,
  // The spend ledger. `in_tokens`/`out_tokens`/`container_ms` are what the turn actually consumed:
  // without them the ledger records that something was charged but not whether the charge covered
  // the spend, which is the only question that matters. `cost_usd` is the provider cost before the
  // tier markup — the number to compare revenue against. `workspace_id` pays; `user_id` is the
  // member whose work it was, or nobody's for the traffic of apps and for storage.
  `CREATE TABLE IF NOT EXISTS lb_credits (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    project_id TEXT,
    kind TEXT NOT NULL,
    credits INTEGER NOT NULL,
    model TEXT,
    note TEXT,
    in_tokens INTEGER NOT NULL DEFAULT 0,
    out_tokens INTEGER NOT NULL DEFAULT 0,
    container_ms INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    byok ${FALSE},
    wallet_debit INTEGER,
    idempotency_key TEXT,
    created_at ${CREATED}
  )`,
  `ALTER TABLE lb_credits ADD COLUMN user_id TEXT`,
  `CREATE INDEX IF NOT EXISTS lb_credits_user_ts ON lb_credits(workspace_id, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_credit_idempotency ON lb_credits(idempotency_key) WHERE idempotency_key IS NOT NULL`,
  // Credits coming *in*: a pack someone bought, or a grant an admin handed over. The spend
  // ledger above cannot hold these — it is summed as "used this period", and a negative row
  // there would quietly refund usage. `ref` is the Stripe session id, unique per purchase, so
  // a webhook Stripe retries three times still grants the credits once.
  `CREATE TABLE IF NOT EXISTS lb_credit_grants (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    credits INTEGER NOT NULL,
    source TEXT NOT NULL,
    amount_usd REAL NOT NULL DEFAULT 0,
    ref TEXT,
    note TEXT,
    stripe_payment_intent_id TEXT,
    stripe_charge_id TEXT,
    stripe_account_id TEXT,
    stripe_mode TEXT,
    created_at ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_credit_grants_user_ts ON lb_credit_grants(workspace_id, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_credit_grants_ref ON lb_credit_grants(ref) WHERE ref IS NOT NULL`,
  // A sandbox container loses its filesystem when it is evicted, so the generated source is
  // mirrored here after every change and written back when a fresh container comes up.
  `CREATE TABLE IF NOT EXISTS lb_app_files (
    app_id TEXT PRIMARY KEY,
    files TEXT NOT NULL,
    updated_at ${CREATED}
  )`,
  // The content of large source files, in pieces: one database value has a size ceiling
  // (api/src/modules/apps/source-store.ts). The trigger keeps them from outliving their tree.
  `CREATE TABLE IF NOT EXISTS lb_app_file_parts (
    app_id TEXT NOT NULL,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (app_id, path, seq)
  )`,
  `CREATE TRIGGER IF NOT EXISTS lb_app_files_parts_gc AFTER DELETE ON lb_app_files
   BEGIN DELETE FROM lb_app_file_parts WHERE app_id = old.app_id; END`,
  // One row per project marking an agent turn that is still running server-side, so a browser
  // refresh can tell "the model is still working" from "the turn ended". `id` is the turn's
  // identity, so its stream can be addressed after the connection that made it is gone: the row is
  // keyed by project — one live turn each — and a later turn must not be read as this one.
  // `touched_at` is the last time the process running this turn said it was still there: a row
  // left open by a process that died is believed only for as long as someone keeps saying so.
  `CREATE TABLE IF NOT EXISTS lb_runs (
    project_id TEXT PRIMARY KEY,
    id TEXT,
    started_at ${CREATED},
    finished_at TEXT,
    progress TEXT,
    touched_at TEXT
  )`,
  // Durable queue state. The job runtime delivers it (a local loop, or a Cloudflare Queue), but this
  // row is the source of truth and the payload contains only an immutable request snapshot;
  // provider credentials never leave it.
  `CREATE TABLE IF NOT EXISTS lb_jobs (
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
    created_at ${CREATED},
    updated_at ${CREATED}
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_jobs_active_project
    ON lb_jobs(project_id)
    WHERE status IN ('queued','waiting_capacity','starting','running','finalizing')`,
  `CREATE INDEX IF NOT EXISTS lb_jobs_reconcile
    ON lb_jobs(created_at) WHERE status = 'queued' AND enqueued_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS lb_jobs_user_active
    ON lb_jobs(user_id, created_at)
    WHERE status IN ('queued','waiting_capacity','starting','running','finalizing')`,
  `CREATE INDEX IF NOT EXISTS lb_jobs_notifications ON lb_jobs(user_id, finished_at DESC)
    WHERE notification_read_at IS NULL AND result ->> 'notification' IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS lb_user_settings (
    user_id TEXT PRIMARY KEY,
    llm_base_url TEXT,
    llm_api_key_enc TEXT,
    llm_model TEXT,
    updated_at ${CREATED}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    enabled ${TRUE},
    created_at ${CREATED},
    updated_at ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_push_subscriptions_user ON lb_push_subscriptions(user_id) WHERE enabled = 1`,
]

/**
 * Tables of the first MCP server, MCP connectors, Composio connections and Google Sheets imports,
 * removed on 2026-12-23. They held third-party credentials, so they are dropped rather than left
 * behind. Children first, and once only: what replaces them may use these names again.
 */
const dropIntegrations = once('drop-integrations', [
  'lb_connection_attempts', 'lb_project_connection_accounts', 'lb_project_connection_defaults', 'lb_sheet_imports', 'lb_connections',
  'lb_composio_usage_events', 'lb_composio_reconciliations',
  'lb_mcp_oauth_sessions', 'lb_project_mcp_servers', 'lb_mcp_approvals', 'lb_mcp_audit', 'lb_mcp_servers', 'lb_mcp_registries',
  'lb_mcp_tokens', 'lb_mcp_authorizations', 'lb_mcp_grants', 'lb_mcp_clients', 'lb_mcp_server_audit',
].map((table) => `DROP TABLE IF EXISTS ${table}`))

/** Everything above and in the modules, with its fingerprint. */
function schema() {
  const statements = [...dropIntegrations, ...toWorkspacesBefore, ...CORE, ...billingSchema, ...templateSchema, ...skillsSchema, ...computersSchema, ...entitlementsSchema, ...refundWalletSchema, ...feedbackSchema, ...buildRequestsSchema, ...leaseSchema, ...runtimeSchema, ...membersSchema, ...teamProfileSchema, ...toWorkspacesAfter]
  return { statements, version: fingerprint(statements) }
}
