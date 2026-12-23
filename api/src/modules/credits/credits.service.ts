import { creditPeriod, effectivePlan, utcMonth } from '@lovbase/core/billing'
import { Injectable, Optional } from '../../di'
import { ConfigService } from '../../config/config.service'
import { Logger } from '../../common/logger'
import { FREE_WELCOME_CREDITS, planOf, type CreditKind, type Plan } from '@lovbase/core/plans'
import type { Usage } from '@lovbase/core/billing'
import { InjectPool, type Pool, type PoolClient, type Queryable } from '../../database/pool.provider'
import { bool, isoIn } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { DomainError } from '../../common/errors'
import { addWalletGrant, spendLots, walletReady } from './wallet'

// Credit meter. One agent turn costs `message`; a Boris build costs `build_app`.
//
// Two pots, and the order matters. The plan's monthly allowance (`included`) is what the
// subscription renews every period and it does not carry over. The wallet (`bonus`) is credits
// someone bought or an admin handed over; it carries over, and the meter only reaches it once the
// month's allowance is gone. Spending is an append-only ledger — nothing is mutated in place, so
// history stays auditable — and the wallet is the one running total, decremented as it is eaten.
//
// The order is the whole reason the wallet is a column rather than another sum: allowance resets
// each period, so if the wallet were also derived from "spend since the period started", every
// bought credit would be handed back on the first of the month.

export type Balance = {
  plan: Plan
  /** The plan's allowance for this period. */
  included: number
  /** How much of that allowance is left. */
  includedLeft: number
  /** Bought or granted credits, which outlive the period. */
  bonus: number
  debt: number
  lockedPurchased: number
  used: number
  left: number
  periodStart: string
  periodEnd: string
}
export type Grant = { credits: number; source: string; amountUsd: number; note: string | null; createdAt: string }
export type UsageRow = { day: string; kind: string; credits: number; turns: number }
export type TopUser = { userId: string; email: string; name: string; plan: string; credits: number; turns: number; lastAt: string }
export type PlatformStats = {
  users: number; paying: number; creditsToday: number; credits30d: number; turns30d: number; builds30d: number
  /** What those 30 days actually cost in provider spend — the other half of the margin question. */
  costUsd30d: number
}

/**
 * `credits`: this account has nothing left. `free_budget`: it does, but free accounts together have
 * spent this month's free budget (`FREE_MONTHLY_BUDGET_USD`), so free work waits for next month.
 */
export type OutOfCreditsReason = 'credits' | 'free_budget'

export class OutOfCredits extends DomainError {
  readonly status = 402
  constructor(public readonly balance: Balance, public readonly reason: OutOfCreditsReason = 'credits') {
    // Both messages keep the words every out-of-credits check looks for.
    super(reason === 'free_budget' ? 'Credits used up: free_budget' : 'Credits used up')
  }
}

/** Also recognizes SDK-wrapped errors and the error text replayed from a saved stream. */
export function isOutOfCredits(error: unknown): boolean {
  const seen = new Set<unknown>()
  while (error && !seen.has(error)) {
    seen.add(error)
    if (error instanceof OutOfCredits) return true
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    if (/out_of_credits|credits used up|not enough credits|insufficient credits/i.test(message)) return true
    error = typeof error === 'object' && 'cause' in error ? error.cause : null
  }
  return false
}

/** Paid credits use the paid invoice anchor; a lapsed subscription returns to calendar-month Free. */
function periodOf(row: { plan: Plan; period_start: string | null; stripe_subscription_id?: string | null; stripe_paid_until?: string | null; stripe_paid_start?: string | null; stripe_interval?: string | null }) {
  const plan = effectivePlan(row)
  const stripeBacked = !!row.stripe_subscription_id && plan === 'pro'
  // Monthly invoices already carry Stripe's exact month-end boundaries. Re-anchoring
  // Feb 28 for one calendar month would reset on Mar 28 before a Mar 31 renewal.
  if (stripeBacked && row.stripe_interval === 'month' && row.stripe_paid_start && row.stripe_paid_until)
    return { start: new Date(row.stripe_paid_start), end: new Date(row.stripe_paid_until) }
  const anchor = plan === 'business' ? row.period_start : row.stripe_subscription_id ? (plan === 'free' ? null : row.stripe_paid_start) : row.period_start
  const period = creditPeriod(anchor ?? null)
  if (stripeBacked && row.stripe_paid_until && new Date(row.stripe_paid_until) < period.end)
    period.end = new Date(row.stripe_paid_until)
  return period
}

@Injectable()
export class CreditsService {
  private readonly log = new Logger('credits')

  /** Accounts known to have had their welcome credits, so the check is one query per process. */
  private readonly welcomed = new Set<string>()

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    @Optional() private readonly cfg?: ConfigService,
  ) {}

  /** USD every free account together may cost this month; unlimited where nothing configures it. */
  private get freeBudgetUsd() {
    return this.cfg?.env.FREE_MONTHLY_BUDGET_USD ?? Number.POSITIVE_INFINITY
  }

  /** What free accounts have cost this calendar month, and what they may. */
  async freeBudget(now = new Date()) {
    await this.schema.ready()
    const r = await this.pool.query('SELECT cost_usd FROM lb_free_spend WHERE period=$1', [utcMonth(now)])
    const spentUsd = Number(r.rows[0]?.cost_usd ?? 0)
    return { period: utcMonth(now), spentUsd, budgetUsd: this.freeBudgetUsd, exhausted: spentUsd >= this.freeBudgetUsd }
  }

  /**
   * A new free account's one-time welcome credits (`FREE_WELCOME_CREDITS`), granted the first time
   * it asks for work or looks at its balance. Lazily rather than at sign-up, so every way of signing
   * up is covered by one path, and idempotent through the grant's unique `ref`.
   *
   * New means it has never spent a credit, never received or bought any, and owes nothing: the
   * welcome is for building a first app, not a top-up for accounts already under way, and never a
   * way around credits frozen by a refund. Paid accounts do not get them either: their allowance
   * already covers a first app.
   */
  async ensureWelcome(userId: string) {
    if (this.welcomed.has(userId) || FREE_WELCOME_CREDITS <= 0) return
    await this.schema.ready()
    const ref = `welcome:${userId}`
    const r = await this.pool.query(
      `SELECT u.plan, u.stripe_subscription_id, u.stripe_paid_until, u.stripe_paid_start,
              EXISTS (SELECT 1 FROM lb_credit_grants g WHERE g.user_id = $1) AS granted,
              EXISTS (SELECT 1 FROM lb_credits c WHERE c.user_id = $1) AS spent,
              u.credit_debt > 0 AS owes
         FROM "user" u WHERE u.id = $1`, [userId])
    const row = r.rows[0]
    if (!row) return
    if (!bool(row.granted) && !bool(row.spent) && !bool(row.owes) && effectivePlan(row) === 'free')
      await this.grant(userId, FREE_WELCOME_CREDITS, { source: 'welcome', ref, note: 'Welcome credits' })
    this.welcomed.add(userId)
  }

  /** Pass `db` from inside a transaction: the platform database runs one at a time, so the pool would wait for it forever. */
  async balanceOf(userId: string, db: Queryable = this.pool): Promise<Balance> {
    await this.schema.ready()
    const u = await db.query(`SELECT plan, period_start, credits_bonus, credit_debt, paid_credit_locked,
      stripe_subscription_id, stripe_paid_start, stripe_paid_until, stripe_interval,
      (SELECT coalesce(sum(remaining),0) FROM lb_wallet_lots WHERE user_id=$1 AND source='purchase') AS paid_remaining
      FROM "user" WHERE id = $1`, [userId])
    const row = u.rows[0] ?? { plan: 'free', period_start: null, credits_bonus: 0 }
    const { start, end } = periodOf(row)
    const spent = await db.query(
      `SELECT coalesce(sum(credits), 0) AS used FROM lb_credits WHERE user_id = $1 AND created_at >= $2`,
      [userId, start.toISOString()])
    const included = planOf(effectivePlan(row)).credits
    const bonus = row.credits_bonus ?? 0
    const lockedPurchased = bool(row.paid_credit_locked) ? row.paid_remaining : 0
    const used = spent.rows[0].used as number
    const includedLeft = Math.max(0, included - used)
    return {
      plan: effectivePlan(row), included, includedLeft, bonus, used, debt: row.credit_debt ?? 0, lockedPurchased,
      left: includedLeft + bonus - lockedPurchased,
      periodStart: start.toISOString(), periodEnd: end.toISOString(),
    }
  }

  /**
   * Gate before starting work. What a turn will cost is not knowable until it has run — tokens are
   * only counted at the end — so the gate is simply "has this user any budget left". A turn can
   * therefore take the balance slightly negative, bounded by the agent's own step and truncation
   * limits, and the next turn is refused.
   */
  async assert(userId: string, _kind: CreditKind): Promise<Balance> {
    await this.assertNotPaused()
    await this.ensureWelcome(userId)
    const b = await this.balanceOf(userId)
    if (b.left <= 0) throw new OutOfCredits(b)
    // Credits someone paid for are spent whatever the free budget says: it bounds gifts, not sales.
    if (b.plan === 'free' && (await this.freeBudget()).exhausted && !(await this.hasPurchased(userId)))
      throw new OutOfCredits(b, 'free_budget')
    return b
  }

  private async hasPurchased(userId: string) {
    const r = await this.pool.query(
      `SELECT coalesce(sum(l.remaining),0) AS n FROM lb_wallet_lots l JOIN "user" u ON u.id = l.user_id
        WHERE l.user_id = $1 AND l.source = 'purchase' AND NOT u.paid_credit_locked`, [userId])
    return Number(r.rows[0]?.n ?? 0) > 0
  }

  /**
   * Adds a free account's charge to the month's free spend, in provider dollars. The part paid for
   * with purchased credits is not a gift and does not count; the rest, welcome credits included,
   * does. Runs inside the charge's transaction, after the wallet has been debited.
   */
  private async recordFreeSpend(db: PoolClient, userId: string, entryKey: string, credits: number, costUsd: number) {
    if (!(costUsd > 0)) return
    const u = await db.query(
      'SELECT plan, stripe_subscription_id, stripe_paid_until, stripe_paid_start FROM "user" WHERE id=$1', [userId])
    if (!u.rows[0] || effectivePlan(u.rows[0]) !== 'free') return
    const paid = await db.query(
      `SELECT coalesce(sum(s.credits),0) AS n FROM lb_wallet_spends s JOIN lb_wallet_lots l ON l.id = s.lot_id
        WHERE s.entry_key = $1 AND l.source = 'purchase'`, [entryKey])
    const gifted = credits > 0 ? Math.max(0, credits - Number(paid.rows[0].n)) / credits : 1
    if (!gifted) return
    await db.query(
      `INSERT INTO lb_free_spend(period, cost_usd) VALUES ($1, $2)
       ON CONFLICT (period) DO UPDATE SET cost_usd = lb_free_spend.cost_usd + excluded.cost_usd, updated_at = excluded.updated_at`,
      [utcMonth(), costUsd * gifted])
  }

  /**
   * Record what a turn actually consumed. Never throws into the caller's path: a missed ledger row
   * must not fail a turn the user already received.
   *
   * `costUsd` is the provider cost *before* the tier markup. Storing both it and the credits
   * charged is what makes "are we making money on this plan" answerable from one query instead of
   * from a spreadsheet.
   */
  async charge(userId: string, c: {
    kind: CreditKind
    idempotencyKey?: string
    credits: number
    costUsd?: number
    usage?: Usage
    containerMs?: number
    byok?: boolean
    projectId?: string
    model?: string
    note?: string
  }) {
    await this.schema.ready()
    const db = await this.pool.connect()
    try {
      // One transaction at a time on the platform database: the ledger row, the wallet debit and
      // the period sum below cannot interleave with another charge or grant for this user.
      await db.query('BEGIN')
      const inserted = await db.query(
        `INSERT INTO lb_credits
           (user_id, project_id, kind, credits, model, note, in_tokens, out_tokens, container_ms, cost_usd, byok, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
        [
          userId, c.projectId ?? null, c.kind, c.credits, c.model ?? null, c.note ?? null,
          c.usage?.inTokens ?? 0, c.usage?.outTokens ?? 0, c.containerMs ?? 0,
          c.costUsd ?? 0, c.byok ?? false, c.idempotencyKey ?? null,
        ])
      if (inserted.rowCount) {
        const before = await db.query('SELECT credits_bonus FROM "user" WHERE id=$1', [userId])
        await this.spendWallet(userId, c.credits, db, `usage:${inserted.rows[0].id}`)
        const after = await db.query('SELECT credits_bonus FROM "user" WHERE id=$1', [userId])
        await db.query('UPDATE lb_credits SET wallet_debit=$2 WHERE id=$1', [inserted.rows[0].id, (before.rows[0]?.credits_bonus ?? 0) - (after.rows[0]?.credits_bonus ?? 0)])
        if (!c.byok) await this.recordFreeSpend(db, userId, `usage:${inserted.rows[0].id}`, c.credits, c.costUsd ?? 0)
      }
      await db.query('COMMIT')
      return true
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {})
      this.log.error(`ledger write failed: ${err instanceof Error ? err.message : String(err)}`)
      return false
    } finally { db.release() }
  }

  /**
   * Take from the wallet whatever part of the last charge the month's allowance could not cover.
   *
   * `walletSpend` in core/src/billing.ts is the definition of the split and the tests that pin it;
   * the expression below is the same arithmetic in SQL, done in one statement against the ledger
   * that already contains the charge, so two turns finishing at the same moment cannot both decide
   * they were the one inside the allowance.
   */
  private async spendWallet(userId: string, credits: number, db: PoolClient, entryKey: string) {
    if (credits <= 0) return
    const u = await db.query(`SELECT plan, period_start, stripe_subscription_id, stripe_paid_start, stripe_paid_until, stripe_interval FROM "user" WHERE id = $1`, [userId])
    if (!u.rows[0]) return
    const included = planOf(effectivePlan(u.rows[0])).credits
    const start = periodOf(u.rows[0]).start.toISOString()
    const spent = await db.query('SELECT coalesce(sum(credits),0) AS used FROM lb_credits WHERE user_id=$1 AND created_at >= $2', [userId, start])
    await spendLots(db, userId, Math.min(credits, Math.max(0, spent.rows[0].used - included)), entryKey)
  }

  /** Per-day usage for one user, for the account page and the admin console. */
  async usageOf(userId: string, days = 30): Promise<UsageRow[]> {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT substr(created_at, 1, 10) AS day, kind, sum(credits) AS credits, count(*) AS turns
         FROM lb_credits
        WHERE user_id = $1 AND created_at > $2
        GROUP BY 1, 2 ORDER BY 1 DESC`, [userId, isoIn(-days * 86_400_000)])
    return r.rows as UsageRow[]
  }

  /** Platform-wide consumption leaderboard for the admin console. */
  async topConsumers(days = 30, limit = 50): Promise<TopUser[]> {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT c.user_id, u.email, u.name, u.plan, sum(c.credits) AS credits, count(*) AS turns,
              max(c.created_at) AS last_at
         FROM lb_credits c JOIN "user" u ON u.id = c.user_id
        WHERE c.created_at > $1
        GROUP BY 1, 2, 3, 4 ORDER BY credits DESC LIMIT $2`, [isoIn(-days * 86_400_000), limit])
    return r.rows.map((x) => ({
      userId: x.user_id, email: x.email, name: x.name, plan: x.plan, credits: x.credits, turns: x.turns, lastAt: x.last_at,
    }))
  }

  async platformStats(): Promise<PlatformStats> {
    await this.schema.ready()
    const since = isoIn(-30 * 86_400_000)
    const r = await this.pool.query(`
      SELECT (SELECT count(*) FROM "user") AS users,
             (SELECT count(*) FROM "user" WHERE plan <> 'free') AS paying,
             (SELECT coalesce(sum(credits), 0) FROM lb_credits WHERE created_at >= strftime('%Y-%m-%dT00:00:00.000Z','now')) AS credits_today,
             (SELECT coalesce(sum(credits), 0) FROM lb_credits WHERE created_at > $1) AS credits_30d,
             (SELECT count(*) FROM lb_credits WHERE created_at > $1) AS turns_30d,
             (SELECT count(*) FROM lb_credits WHERE kind = 'build_app' AND created_at > $1) AS builds_30d,
             (SELECT coalesce(sum(cost_usd), 0) FROM lb_credits WHERE created_at > $1) AS cost_usd_30d`, [since])
    const x = r.rows[0]
    return {
      users: x.users, paying: x.paying, creditsToday: x.credits_today,
      credits30d: x.credits_30d, turns30d: x.turns_30d, builds30d: x.builds_30d,
      costUsd30d: x.cost_usd_30d,
    }
  }

  /**
   * Put credits in a user's wallet — a pack they bought, or a grant from an admin. A negative
   * amount claws them back, bounded at zero.
   *
   * `ref` is what makes a purchase idempotent: Stripe retries a webhook it did not hear back from,
   * and the unique index on it turns the second delivery into a no-op rather than a second pack.
   * Returns false when the grant was already applied.
   */
  async grant(userId: string, amount: number, meta: {
    source?: 'admin' | 'purchase' | 'welcome'; amountUsd?: number; ref?: string; note?: string
  } = {}): Promise<boolean> {
    await this.schema.ready()
    if (!Number.isSafeInteger(amount) || amount === 0) return false
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await this.assertNotPaused(client)
      await walletReady(client, userId)
      const ins = await client.query(
        `INSERT INTO lb_credit_grants (user_id, credits, source, amount_usd, ref, note)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING id`,
        [userId, amount, meta.source ?? 'admin', meta.amountUsd ?? 0, meta.ref ?? null, meta.note ?? null])
      if (!ins.rowCount) { await client.query('ROLLBACK'); return false }
      await addWalletGrant(client, userId, ins.rows[0].id, amount, meta.source ?? 'admin')
      await client.query('COMMIT')
      return true
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  /** What went into one user's wallet, newest first. The account page and the admin drawer read it. */
  async grantsOf(userId: string, limit = 20): Promise<Grant[]> {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT credits, source, amount_usd, note, created_at FROM lb_credit_grants
        WHERE user_id = $1 ORDER BY created_at DESC, rowid DESC LIMIT $2`, [userId, limit])
    return r.rows.map((x) => ({
      credits: x.credits, source: x.source, amountUsd: Number(x.amount_usd), note: x.note,
      createdAt: new Date(x.created_at).toISOString(),
    }))
  }

  /**
   * Set the plan and anchor the billing period to now.
   *
   * The wallet is deliberately left alone. It used to be zeroed here, which was harmless while the
   * only way to fill it was an admin typing a number, and is not once it holds credits somebody
   * paid for: upgrading would have burned them.
   */
  async setPlan(userId: string, plan: Plan, opts: { resetPeriod?: boolean } = {}) {
    await this.assertNotPaused()
    await this.pool.query(
      `UPDATE "user" SET plan = $2, plan_since = $3${opts.resetPeriod ? ', period_start = $3' : ''} WHERE id = $1`,
      [userId, plan, new Date().toISOString()])
  }

  private async assertNotPaused(db: Queryable = this.pool) {
    await this.schema.ready()
    const control = await db.query('SELECT paused FROM lb_billing_control WHERE id=1')
    if (bool(control.rows[0]?.paused)) throw new DomainError('Billing maintenance: generation and wallet changes are temporarily paused')
  }
}
