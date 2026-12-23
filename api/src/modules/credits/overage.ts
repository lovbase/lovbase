import type { WorkspaceId } from '../workspaces/workspace.types'
import { creditPeriod, effectivePlan } from '@lovbase/core/billing'
import { OVERAGE_APP_RESERVE, OVERAGE_FIRST_LIMIT, OVERAGE_LIMITS, planOf, type Plan } from '@lovbase/core/plans'
import type { Queryable } from '../../database/pool.provider'
import { NOW } from '../../database/sql'

// Usage past the plan. A charge is paid from the month's allowance, then from the wallet, and what
// neither covers is billed at the end of the billing month if the account allows it. This file
// decides who allows it and how much; OverageService turns a closed month into an invoice.
//
// Plain functions over a connection, because the meter and the storage quota both ask from inside
// a transaction of their own.

/** The columns of lb_workspaces every function here reads. */
export const BILLING_COLUMNS = `personal_of, plan, period_start, credits_bonus, credit_debt, paid_credit_locked, spend_limit,
  stripe_subscription_id, stripe_status, stripe_interval, stripe_paid_start, stripe_paid_until, stripe_renewed_at`

export type BillingRow = {
  personal_of?: string | null
  plan: Plan
  period_start: string | null
  credit_debt?: number | null
  spend_limit?: number | null
  stripe_subscription_id?: string | null
  stripe_status?: string | null
  stripe_interval?: string | null
  stripe_paid_start?: string | null
  stripe_paid_until?: string | null
  stripe_renewed_at?: string | null
}

/**
 * The month's allowance. The free one is a gift to a person, so it comes with their personal
 * workspace and not with every workspace they make.
 */
export const includedCredits = (row: BillingRow) => {
  const plan = effectivePlan(row)
  return plan === 'free' && !row.personal_of ? 0 : planOf(plan).credits
}

/** Paid credits use the paid invoice anchor; a lapsed subscription returns to calendar-month Free. */
export function periodOf(row: BillingRow) {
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

export type Overage = {
  /** There is a subscription in good standing to bill, so the owner may choose a limit. */
  available: boolean
  /** Credits past the plan the owner agreed to pay for each month; 0 is off. */
  limit: number
  /** The highest limit the owner may choose now: all of them once the card has paid a second time. */
  maxLimit: number
  /** Credits past the plan so far this month, all of them on the next invoice. */
  used: number
  /** What building may still use. */
  left: number
  /** What published apps and stored data may still use: `left` and the reserve (OVERAGE_APP_RESERVE). */
  appsLeft: number
  /** An earlier month's usage could not be collected. Nothing more is billed until it is. */
  unpaid: boolean
}

/** A subscription that Stripe is collecting. Admin-made plans have none, so they stop at the allowance. */
const billable = (row: BillingRow) =>
  effectivePlan(row) === 'pro' && !!row.stripe_subscription_id && row.stripe_status === 'active' && !(Number(row.credit_debt ?? 0) > 0)

export async function overageOf(db: Queryable, workspaceId: WorkspaceId, row: BillingRow): Promise<Overage> {
  const r = await db.query(
    `SELECT (SELECT credits FROM lb_overage WHERE workspace_id=$1 AND period_start=$2) AS used,
            EXISTS (SELECT 1 FROM lb_overage WHERE workspace_id=$1 AND status='failed') AS unpaid,
            EXISTS (SELECT 1 FROM lb_overage WHERE workspace_id=$1 AND status='paid') AS paid`,
    [workspaceId, periodOf(row).start.toISOString()])
  const used = Number(r.rows[0]?.used ?? 0), unpaid = !!Number(r.rows[0]?.unpaid ?? 0)
  const available = billable(row)
  const limit = available ? Number(row.spend_limit ?? 0) : 0
  const open = limit > 0 && !unpaid
  // A renewal, or an invoice for usage, which is the only second payment a yearly plan makes for a year.
  const paidAgain = !!row.stripe_renewed_at || !!Number(r.rows[0]?.paid ?? 0)
  return {
    available, limit, used, unpaid, maxLimit: paidAgain ? Math.max(...OVERAGE_LIMITS) : OVERAGE_FIRST_LIMIT,
    left: open ? Math.max(0, limit - used) : 0,
    appsLeft: open ? Math.max(0, limit + OVERAGE_APP_RESERVE - used) : 0,
  }
}

export const readBilling = async (db: Queryable, workspaceId: WorkspaceId) =>
  (await db.query(`SELECT ${BILLING_COLUMNS} FROM lb_workspaces WHERE id=$1`, [workspaceId])).rows[0] as BillingRow | undefined

/**
 * Puts what the allowance and the wallet could not cover on the month's bill, and returns how much
 * of it was. The limit is a promise about money, so the part past it (the end of a request that
 * was already running) is dropped, not billed. Inside the charge's transaction.
 */
export async function addOverage(db: Queryable, workspaceId: WorkspaceId, row: BillingRow, credits: number, forApps: boolean): Promise<number> {
  if (credits <= 0) return 0
  const o = await overageOf(db, workspaceId, row)
  const billed = Math.min(credits, forApps ? o.appsLeft : o.left)
  if (billed <= 0) return 0
  const { start, end } = periodOf(row)
  const added = await db.query(
    `INSERT INTO lb_overage(workspace_id, period_start, period_end, credits) VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, period_start) DO UPDATE SET credits = lb_overage.credits + excluded.credits, updated_at = ${NOW}
       WHERE lb_overage.status = 'open' RETURNING credits`,
    [workspaceId, start.toISOString(), end.toISOString(), billed])
  if (!added.rowCount) return 0
  const total = Number(added.rows[0].credits)
  if (total >= o.limit) await alertOnce(db, workspaceId, start, 'limit')
  else if (total >= o.limit * 0.8) await alertOnce(db, workspaceId, start, 'limit_near')
  return billed
}

export type UsageAlert = 'included_near' | 'included' | 'limit_near' | 'limit'

/** Queues one notification per threshold per month; OverageService delivers it. */
export async function alertOnce(db: Queryable, workspaceId: WorkspaceId, periodStart: Date, level: UsageAlert) {
  await db.query('INSERT INTO lb_usage_alerts(workspace_id, period_start, level) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [workspaceId, periodStart.toISOString(), level])
}

/** A paid month's allowance is nearly or entirely used, judged from the sum before and after a charge. */
export async function alertIncluded(db: Queryable, workspaceId: WorkspaceId, row: BillingRow, before: number, after: number) {
  if (effectivePlan(row) !== 'pro') return
  const { credits } = planOf('pro')
  if (after >= credits) { if (before < credits) await alertOnce(db, workspaceId, periodOf(row).start, 'included') }
  else if (after >= credits * 0.8 && before < credits * 0.8) await alertOnce(db, workspaceId, periodOf(row).start, 'included_near')
}
