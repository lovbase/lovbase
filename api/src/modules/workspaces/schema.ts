import { NOW } from '../../database/sql'
import { once } from '../../database/once'

const CREATED = `TEXT NOT NULL DEFAULT (${NOW})`
const FALSE = `INTEGER NOT NULL DEFAULT 0`

/**
 * Who owns projects and who pays. Everything about money is on the workspace, never on a person:
 * the plan, the Stripe customer and subscription, the wallet, the spending limit. `spend_limit` is
 * what an owner agreed to pay each month for usage past the plan, in credits; NULL was never asked
 * and pays for nothing. `stripe_renewed_at` is when a renewal was first seen paid, which opens the
 * higher limits.
 */
export const workspaceSchema = [
  `CREATE TABLE IF NOT EXISTS lb_workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    personal_of TEXT UNIQUE REFERENCES "user"(id) ON DELETE CASCADE,
    plan TEXT NOT NULL DEFAULT 'free',
    plan_since TEXT,
    period_start TEXT,
    credits_bonus INTEGER NOT NULL DEFAULT 0,
    spend_limit INTEGER,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    stripe_account_id TEXT,
    stripe_mode TEXT,
    stripe_paid_until TEXT,
    stripe_paid_start TEXT,
    stripe_status TEXT,
    stripe_interval TEXT,
    stripe_cancel_at_period_end ${FALSE},
    stripe_entitlement_revoked_at TEXT,
    stripe_renewed_at TEXT,
    credit_debt INTEGER NOT NULL DEFAULT 0 CHECK (credit_debt >= 0),
    paid_credit_locked ${FALSE},
    wallet_lots_ready ${FALSE},
    created_at ${CREATED}
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_workspace_customer ON lb_workspaces(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS lb_workspace_members (
    workspace_id TEXT NOT NULL REFERENCES lb_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner','member')),
    created_at ${CREATED}, PRIMARY KEY (workspace_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_workspace_members_user ON lb_workspace_members(user_id)`,
  // One invitation link per workspace: making a new one ends the old one. Only its hash is kept.
  `CREATE TABLE IF NOT EXISTS lb_workspace_invites (
    workspace_id TEXT PRIMARY KEY REFERENCES lb_workspaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL, created_at ${CREATED}
  )`,
  // The workspace a person is looking at. Projects know their own; this is for everything else.
  `ALTER TABLE "user" ADD COLUMN active_workspace_id TEXT`,
  // Every way of signing up ends in this insert, so nobody is ever without a workspace.
  `CREATE TRIGGER IF NOT EXISTS lb_user_workspace AFTER INSERT ON "user" BEGIN
    INSERT INTO lb_workspaces(id, personal_of) VALUES (NEW.id, NEW.id);
    INSERT INTO lb_workspace_members(workspace_id, user_id, role) VALUES (NEW.id, NEW.id, 'owner'); END`,
  // For accounts older than the trigger; does nothing once each has one.
  `INSERT OR IGNORE INTO lb_workspaces(id, personal_of, created_at) SELECT id, id, "createdAt" FROM "user"`,
  `INSERT OR IGNORE INTO lb_workspace_members(workspace_id, user_id, role) SELECT id, personal_of, 'owner' FROM lb_workspaces WHERE personal_of IS NOT NULL`,
]

// ── From accounts to workspaces ──
// Before workspaces a person owned the projects and paid. Each person's personal workspace takes
// their id, so the values stay as they are and only what they refer to changes. Columns are
// renamed; a table whose column referenced "user" is put aside, made again and filled, because
// SQLite cannot change a reference.

const RENAMED: [table: string, column: string][] = [
  ['lb_projects', 'owner_id'], ['lb_folders', 'owner_id'],
  ...['lb_credits', 'lb_credit_grants', 'lb_wallet_lots', 'lb_billing_refunds', 'lb_credit_reversals',
    'lb_credit_debt_entries', 'lb_subscription_revocations', 'lb_billing_actions'].map((t): [string, string] => [t, 'user_id']),
]

const REMADE: Record<string, string> = {
  lb_team_profiles: 'name, kind, currency, about, updated_at',
  lb_billing_sync: 'version, attempts, updated_at',
  lb_checkout_sessions: 'id, kind, target, yearly, status, created_at',
  lb_overage: 'period_start, period_end, credits, status, stripe_invoice_id, stripe_item_id, attempts, created_at, updated_at',
  lb_usage_alerts: 'period_start, level, sent_at, created_at',
  lb_storage_files: 'key, project_id, category, bytes, updated_at',
  lb_storage_reservations: 'id, key, project_id, category, bytes, delta, expires_at',
  lb_publish_reservations: 'app_id, expires_at',
  lb_data_usage: 'period, requests, rows_read, rows_written, updated_at, billed_credits',
  lb_storage_usage: 'period, mb_days, sampled_on, billed_credits, updated_at',
}

const MOVED = ['plan', 'plan_since', 'period_start', 'credits_bonus', 'spend_limit', 'stripe_customer_id', 'stripe_subscription_id',
  'stripe_account_id', 'stripe_mode', 'stripe_paid_until', 'stripe_paid_start', 'stripe_status', 'stripe_interval',
  'stripe_cancel_at_period_end', 'stripe_entitlement_revoked_at', 'stripe_renewed_at', 'credit_debt', 'paid_credit_locked', 'wallet_lots_ready']

/** Ahead of every other statement: `CREATE TABLE IF NOT EXISTS` must find the new shape or nothing. */
export const toWorkspacesBefore = once('workspaces', [
  ...Object.keys(REMADE).flatMap((t) => [`CREATE TABLE IF NOT EXISTS _was_${t} AS SELECT * FROM ${t}`, `DROP TABLE IF EXISTS ${t}`]),
  ...RENAMED.map(([t, column]) => `ALTER TABLE ${t} RENAME COLUMN ${column} TO workspace_id`),
])

/** After every other statement. */
export const toWorkspacesAfter = once('workspaces', [
  `UPDATE lb_projects SET created_by = workspace_id WHERE created_by IS NULL`,
  ...MOVED.map((c) => `UPDATE lb_workspaces SET ${c} = (SELECT u.${c} FROM "user" u WHERE u.id = lb_workspaces.id) WHERE personal_of IS NOT NULL`),
  ...Object.entries(REMADE).map(([t, columns]) => `INSERT OR IGNORE INTO ${t}(workspace_id, ${columns}) SELECT user_id, ${columns} FROM _was_${t}`),
  ...Object.keys(REMADE).map((t) => `DROP TABLE IF EXISTS _was_${t}`),
])
