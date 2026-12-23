import { NOW } from '../../database/sql'

// Billing's own tables. Its columns on the core tables ("user" Stripe linkage and wallet state,
// lb_credit_grants' Stripe payment association) are declared with those tables in
// database/schema.service.ts; only the indexes over them live here.
const CREATED = `TEXT NOT NULL DEFAULT (${NOW})`

export const billingSchema = [
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_stripe_customer ON "user"(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS lb_billing_sync (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0,
    updated_at ${CREATED}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_billing_control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
    storage_ready INTEGER NOT NULL DEFAULT 0 CHECK (storage_ready IN (0,1))
  )`,
  `INSERT INTO lb_billing_control(id) VALUES(1) ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS lb_billing_migrations (
    user_id TEXT NOT NULL REFERENCES "user"(id), migration TEXT NOT NULL,
    before_state TEXT NOT NULL, report TEXT NOT NULL, created_at ${CREATED},
    PRIMARY KEY (user_id, migration)
  )`,
  `CREATE TABLE IF NOT EXISTS lb_billing_events (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at ${CREATED}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_checkout_sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, target TEXT NOT NULL, yearly INTEGER NOT NULL DEFAULT 0 CHECK (yearly IN (0,1)),
    status TEXT NOT NULL DEFAULT 'pending', created_at ${CREATED}
  )`,
  // Per-account lease serializing Stripe work (checkout, webhook application) across processes
  // without an open transaction; an abandoned lease expires at `until`.
  `CREATE TABLE IF NOT EXISTS lb_billing_leases (key TEXT PRIMARY KEY, owner TEXT NOT NULL, until TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS lb_checkout_user ON lb_checkout_sessions(user_id, created_at DESC)`,
  // Usage past the plan. `spend_limit` is what the owner agreed to pay for it each month, in
  // credits; NULL is an account that was never asked, which pays for nothing.
  `ALTER TABLE "user" ADD COLUMN spend_limit INTEGER`,
  // The part of a ledger row that went on the bill, beside `wallet_debit`.
  `ALTER TABLE lb_credits ADD COLUMN overage_credits INTEGER NOT NULL DEFAULT 0`,
  // One row per account per billing month. open: accruing, or closed and waiting for an invoice;
  // billing: an invoice was chosen, its line may not exist yet; invoiced: the line exists; then
  // paid, failed, or waived.
  `CREATE TABLE IF NOT EXISTS lb_overage (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    period_start TEXT NOT NULL, period_end TEXT NOT NULL,
    credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','billing','invoiced','paid','failed','waived')),
    stripe_invoice_id TEXT, stripe_item_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    created_at ${CREATED}, updated_at ${CREATED}, PRIMARY KEY (user_id, period_start)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_overage_status ON lb_overage(status, period_end)`,
  `CREATE INDEX IF NOT EXISTS lb_overage_invoice ON lb_overage(stripe_invoice_id) WHERE stripe_invoice_id IS NOT NULL`,
  // One notification per threshold per billing month.
  `CREATE TABLE IF NOT EXISTS lb_usage_alerts (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, period_start TEXT NOT NULL,
    level TEXT NOT NULL, sent_at TEXT, created_at ${CREATED}, PRIMARY KEY (user_id, period_start, level)
  )`,
  // When a subscription renewal was first seen paid, which opens the higher spending limits.
  `ALTER TABLE "user" ADD COLUMN stripe_renewed_at TEXT`,
]

/** The refund-aware wallet: purchase lots, spends, reversals, debt and the durable action outbox. */
export const refundWalletSchema = [
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_grant_charge ON lb_credit_grants(stripe_charge_id) WHERE stripe_charge_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lb_grant_pi ON lb_credit_grants(stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS lb_wallet_lots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
    grant_id INTEGER UNIQUE REFERENCES lb_credit_grants(id), source TEXT NOT NULL,
    credits INTEGER NOT NULL CHECK (credits >= 0), remaining INTEGER NOT NULL CHECK (remaining >= 0),
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed >= 0), revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked >= 0),
    debt_settled INTEGER NOT NULL DEFAULT 0 CHECK (debt_settled >= 0), created_at ${CREATED},
    CHECK (credits = remaining + consumed + revoked + debt_settled)
  )`,
  `CREATE INDEX IF NOT EXISTS lb_wallet_fifo ON lb_wallet_lots(user_id, created_at, id)`,
  `CREATE TABLE IF NOT EXISTS lb_wallet_spends (
    entry_key TEXT NOT NULL, lot_id INTEGER NOT NULL REFERENCES lb_wallet_lots(id),
    credits INTEGER NOT NULL CHECK (credits > 0), created_at ${CREATED}, PRIMARY KEY (entry_key, lot_id)
  )`,
  `CREATE TABLE IF NOT EXISTS lb_billing_refunds (
    stripe_refund_id TEXT PRIMARY KEY, stripe_charge_id TEXT NOT NULL, stripe_payment_intent_id TEXT,
    stripe_account_id TEXT NOT NULL, stripe_mode TEXT NOT NULL, user_id TEXT,
    amount_cents INTEGER NOT NULL, original_amount_cents INTEGER NOT NULL,
    cumulative_refunded_cents INTEGER NOT NULL, status TEXT NOT NULL,
    created_at ${CREATED}, updated_at ${CREATED}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_credit_reversals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
    refund_id TEXT NOT NULL REFERENCES lb_billing_refunds(stripe_refund_id),
    grant_id INTEGER NOT NULL REFERENCES lb_credit_grants(id),
    granted_credits INTEGER NOT NULL, target_credits INTEGER NOT NULL,
    revoked_unused_credits INTEGER NOT NULL CHECK (revoked_unused_credits >= 0),
    used_credits INTEGER NOT NULL CHECK (used_credits >= 0), debt_credits INTEGER NOT NULL CHECK (debt_credits >= 0),
    status TEXT NOT NULL DEFAULT 'complete', created_at ${CREATED},
    UNIQUE (grant_id, target_credits)
  )`,
  `CREATE TABLE IF NOT EXISTS lb_credit_debt_entries (
    entry_key TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta INTEGER NOT NULL,
    reversal_id INTEGER REFERENCES lb_credit_reversals(id), grant_id INTEGER REFERENCES lb_credit_grants(id),
    actor TEXT, reason TEXT NOT NULL, created_at ${CREATED}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_subscription_revocations (
    subscription_id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    invoice_id TEXT, charge_id TEXT NOT NULL, reason TEXT NOT NULL, created_at ${CREATED}
  )`,
  `CREATE TABLE IF NOT EXISTS lb_billing_actions (
    action_key TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT,
    payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0, available_at ${CREATED}, lease_until TEXT,
    review_reason TEXT, created_at ${CREATED}, updated_at ${CREATED}
  )`,
  `CREATE INDEX IF NOT EXISTS lb_billing_action_pending ON lb_billing_actions(status, available_at)`,
  `CREATE TABLE IF NOT EXISTS lb_billing_admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, action_key TEXT NOT NULL, actor TEXT NOT NULL, operation TEXT NOT NULL,
    reason TEXT NOT NULL, created_at ${CREATED}
  )`,
]
