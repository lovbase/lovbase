import type { WorkspaceId } from '../workspaces/workspace.types'
import { Stripe } from 'stripe'
import { effectivePlan, usd } from '@lovbase/core/billing'
import { OVERAGE_APP_RESERVE, OVERAGE_LIMITS, OVERAGE_MIN_INVOICE, PLANS } from '@lovbase/core/plans'
import { Injectable, Optional } from '../../di'
import { Logger } from '../../common/logger'
import { DomainError } from '../../common/errors'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { bool, iso, isoIn, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { overageOf, readBilling, type UsageAlert } from '../credits/overage'
import { PushService } from '../push/push.service'
import { STRIPE_API_VERSION } from './stripe-contract'

const HOUR = 3600_000
/** Stripe's smallest card charge in USD, in cents. Less than this from an ended subscription is let go. */
const SMALLEST_CHARGE = 50
const idOf = (v: string | { id: string } | null | undefined) => typeof v === 'string' ? v : v?.id

type Row = { workspace_id: string; period_start: string; period_end: string; credits: number }

/**
 * Collects usage past the plan (`lb_overage`, filled by CreditsService as charges land).
 *
 * A closed month goes on the invoice Stripe is about to send anyway: on `invoice.created` the
 * renewal is still a draft, and the usage becomes a line on it. Where no renewal is coming, a
 * yearly plan or a subscription that ended, or where that webhook never arrived, the maintenance
 * tick makes an invoice of its own.
 *
 * Nothing here may bill a month twice. A row is claimed for one invoice before its line is made;
 * a line carries the month in its metadata and an idempotency key; and a row left half way is
 * finished by asking Stripe what is on that invoice, never by assuming.
 */
@Injectable()
export class OverageService {
  private client?: Stripe
  private readonly log = new Logger('overage')

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly cfg: ConfigService,
    private readonly schema: SchemaService,
    @Optional() private readonly push?: PushService,
  ) {}

  private get stripe() {
    return this.client ??= new Stripe(this.cfg.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 2, timeout: 20_000 })
  }

  /** The owner's own choice of how much usage past the plan may cost a month. */
  async setLimit(workspaceId: WorkspaceId, limit: number) {
    await this.schema.ready()
    if (!(OVERAGE_LIMITS as readonly number[]).includes(limit)) throw new DomainError('Choose one of the offered limits')
    const row = await readBilling(this.pool, workspaceId)
    const current = row && await overageOf(this.pool, workspaceId, row)
    if (!current?.available) throw new DomainError('Usage past the plan needs an active Pro subscription')
    if (limit > current.maxLimit)
      throw new DomainError(`Limits above ${usd(current.maxLimit)} open once your card has paid a second time, for a renewal or for usage`)
    await this.pool.query('UPDATE lb_workspaces SET spend_limit=$2 WHERE id=$1', [workspaceId, limit])
  }

  /** An invoice event, after billing has applied it. Safe to repeat. */
  async onInvoice(workspaceId: WorkspaceId, type: string, invoiceId: string | undefined) {
    if (!invoiceId) return
    await this.schema.ready()
    if (type === 'invoice.created') {
      const due = await this.pool.query(`SELECT 1 FROM lb_overage WHERE workspace_id=$1 AND
        ((status='open' AND credits>0 AND period_end<=$2) OR (status='billing' AND stripe_invoice_id=$3))`, [workspaceId, iso(), invoiceId])
      if (!due.rowCount) return
      const invoice = await this.stripe.invoices.retrieve(invoiceId)
      if (invoice.status !== 'draft' || invoice.billing_reason !== 'subscription_cycle') return
      await this.claim(workspaceId, invoice.id)
      await this.addLines(invoice)
      return
    }
    if ((await this.pool.query('SELECT 1 FROM lb_overage WHERE stripe_invoice_id=$1', [invoiceId])).rowCount)
      await this.record(await this.stripe.invoices.retrieve(invoiceId))
  }

  /** The maintenance tick. Each workspace fails on its own. */
  async run(limit = 20) {
    await this.schema.ready()
    await this.sendAlerts()
    if (!this.cfg.billingEnabled) return
    if (bool((await this.pool.query('SELECT paused FROM lb_billing_control WHERE id=1')).rows[0]?.paused)) return
    // Claimed, but the process died before the lines were known to exist.
    const stuck = await this.pool.query(`SELECT DISTINCT stripe_invoice_id AS id FROM lb_overage
      WHERE status='billing' AND updated_at<$1 LIMIT $2`, [isoIn(-5 * 60_000), limit])
    for (const { id } of stuck.rows) await this.attempt(id, async () => this.addLines(await this.stripe.invoices.retrieve(id)))
    for (const workspaceId of await this.withoutRenewal(limit)) await this.attempt(workspaceId, () => this.invoice(workspaceId))
    // Payment webhooks can be lost; an outcome is asked for a few times a day until there is one.
    const waiting = await this.pool.query(`SELECT DISTINCT stripe_invoice_id AS id FROM lb_overage
      WHERE status IN ('invoiced','failed') AND updated_at<$1 LIMIT $2`, [isoIn(-6 * HOUR), limit])
    for (const { id } of waiting.rows) await this.attempt(id, async () => {
      await this.pool.query(`UPDATE lb_overage SET updated_at=${NOW} WHERE stripe_invoice_id=$1`, [id])
      await this.record(await this.stripe.invoices.retrieve(id))
    })
  }

  private async attempt(what: string, fn: () => Promise<unknown>) {
    try { await fn() } catch (error) {
      this.log.warn(`usage billing for ${what} will be retried: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Puts every closed month of the account on this invoice. The database decides who gets a row. */
  private async claim(workspaceId: WorkspaceId, invoiceId: string) {
    await this.pool.query(`UPDATE lb_overage SET status='billing', stripe_invoice_id=$2, updated_at=${NOW}
      WHERE workspace_id=$1 AND status='open' AND credits>0 AND period_end<=$3`, [workspaceId, invoiceId, iso()])
  }

  private async addLines(invoice: Stripe.Invoice) {
    const rows = (await this.pool.query(`SELECT workspace_id, period_start, period_end, credits FROM lb_overage
      WHERE stripe_invoice_id=$1 AND status='billing' ORDER BY period_start`, [invoice.id])).rows as Row[]
    if (!rows.length) return
    const existing = await this.stripe.invoiceItems.list({ invoice: invoice.id, limit: 100 })
    for (const row of rows) {
      let item: { id: string } | undefined = existing.data.find((i) => i.metadata?.workspaceId === row.workspace_id && i.metadata?.usagePeriod === row.period_start)
      if (!item && invoice.status !== 'draft') {
        // Finalized without the line: this month still has to be billed, on another invoice.
        await this.pool.query(`UPDATE lb_overage SET status='open', stripe_invoice_id=NULL, attempts=attempts+1, updated_at=${NOW}
          WHERE workspace_id=$1 AND period_start=$2 AND status='billing'`, [row.workspace_id, row.period_start])
        continue
      }
      item ??= await this.stripe.invoiceItems.create({
        customer: idOf(invoice.customer)!, invoice: invoice.id, currency: 'usd', amount: row.credits, discountable: false,
        description: `Usage past the plan, ${row.period_start.slice(0, 10)} to ${row.period_end.slice(0, 10)}`,
        metadata: { workspaceId: row.workspace_id, usagePeriod: row.period_start },
      }, { idempotencyKey: `lovbase-usage-${row.workspace_id}-${row.period_start}-${invoice.id}` })
      await this.pool.query(`UPDATE lb_overage SET status='invoiced', stripe_item_id=$3, updated_at=${NOW}
        WHERE workspace_id=$1 AND period_start=$2 AND status='billing'`, [row.workspace_id, row.period_start, item.id])
    }
  }

  /** What became of an invoice. A failed one blocks further usage past the plan until it is paid. */
  private async record(invoice: Stripe.Invoice) {
    const status = invoice.status === 'paid' ? 'paid'
      : invoice.status === 'void' ? 'waived'
      : invoice.status === 'uncollectible' || (invoice.status === 'open' && invoice.attempted) ? 'failed' : null
    if (status) await this.pool.query(`UPDATE lb_overage SET status=$2, updated_at=${NOW}
      WHERE stripe_invoice_id=$1 AND status IN ('invoiced','failed') AND status<>$2`, [invoice.id, status])
  }

  /** Accounts with a closed month that no renewal invoice is going to carry. */
  private async withoutRenewal(limit: number): Promise<WorkspaceId[]> {
    const r = await this.pool.query(`SELECT o.workspace_id, sum(o.credits) AS credits, min(o.period_end) AS closed,
        u.stripe_status AS status, u.stripe_interval AS interval, u.stripe_account_id AS account, u.stripe_mode AS mode
      FROM lb_overage o JOIN lb_workspaces u ON u.id=o.workspace_id
      WHERE o.status='open' AND o.credits>0 AND o.period_end<=$1 GROUP BY o.workspace_id ORDER BY closed`, [isoIn(-2 * HOUR)])
    const due: WorkspaceId[] = []
    for (const row of r.rows) {
      if (row.account !== this.cfg.env.STRIPE_ACCOUNT_ID || row.mode !== this.cfg.env.STRIPE_MODE) continue
      const live = row.status === 'active' || row.status === 'past_due'
      // Stripe holds a renewal for its webhook for up to three days before sending it without us.
      if (live && row.interval === 'month' && row.closed > isoIn(-72 * HOUR)) continue
      if (live && row.credits < OVERAGE_MIN_INVOICE) continue
      if (row.credits < SMALLEST_CHARGE) {
        await this.pool.query(`UPDATE lb_overage SET status='waived', updated_at=${NOW} WHERE workspace_id=$1 AND status='open' AND period_end<=$2`, [row.workspace_id, iso()])
        continue
      }
      due.push(row.workspace_id)
      if (due.length >= limit) break
    }
    return due
  }

  private async invoice(workspaceId: WorkspaceId) {
    const user = (await this.pool.query('SELECT stripe_customer_id, stripe_subscription_id FROM lb_workspaces WHERE id=$1', [workspaceId])).rows[0]
    const first = (await this.pool.query(`SELECT period_start, attempts FROM lb_overage
      WHERE workspace_id=$1 AND status='open' AND credits>0 AND period_end<=$2 ORDER BY period_start LIMIT 1`, [workspaceId, iso()])).rows[0]
    if (!user?.stripe_customer_id || !first) return
    // Checkout saves the card on the subscription, where an invoice outside it does not look.
    const card = user.stripe_subscription_id
      ? idOf((await this.stripe.subscriptions.retrieve(user.stripe_subscription_id)).default_payment_method) : undefined
    const created = await this.stripe.invoices.create({
      customer: user.stripe_customer_id, collection_method: 'charge_automatically', auto_advance: true,
      pending_invoice_items_behavior: 'exclude', description: 'Lovbase usage past the plan',
      metadata: { workspaceId, kind: 'usage' }, ...(card ? { default_payment_method: card } : {}),
    }, { idempotencyKey: `lovbase-usage-invoice-${workspaceId}-${first.period_start}-${first.attempts}` })
    await this.claim(workspaceId, created.id)
    // Read back: a repeated create answers with the invoice as it was then, not as it is now.
    await this.addLines(await this.stripe.invoices.retrieve(created.id))
  }

  private async sendAlerts() {
    const r = await this.pool.query('SELECT workspace_id, period_start, level FROM lb_usage_alerts WHERE sent_at IS NULL LIMIT 50')
    for (const alert of r.rows) {
      const claimed = await this.pool.query(`UPDATE lb_usage_alerts SET sent_at=${NOW}
        WHERE workspace_id=$1 AND period_start=$2 AND level=$3 AND sent_at IS NULL RETURNING level`, [alert.workspace_id, alert.period_start, alert.level])
      if (!claimed.rowCount || !this.push) continue
      const row = await readBilling(this.pool, alert.workspace_id)
      if (!row || effectivePlan(row) !== 'pro') continue
      const { limit } = await overageOf(this.pool, alert.workspace_id, row)
      const owners = await this.pool.query(`SELECT user_id FROM lb_workspace_members WHERE workspace_id=$1 AND role='owner'`, [alert.workspace_id])
      const note = { ...alertText(alert.level, limit), url: '/home?settings=billing', tag: `usage:${alert.workspace_id}:${alert.period_start}:${alert.level}` }
      for (const { user_id } of owners.rows) await this.push.notify(user_id, note)
    }
  }
}

function alertText(level: UsageAlert, limit: number): { title: string; body: string } {
  const included = usd(PLANS.pro.credits)
  if (level === 'included_near') return { title: 'Most of this month’s included usage is spent', body: `Your plan includes ${included} a month, and 80% of it is used.` }
  if (level === 'included') return {
    title: `This month’s included ${included} is used up`,
    body: limit > 0 ? `Usage now goes on your next invoice, up to the ${usd(limit)} limit you can change in Settings.` : 'Building pauses once your balance is gone. Set a spending limit in Settings to continue.',
  }
  if (level === 'limit_near') return { title: 'Close to your spending limit', body: `80% of this month’s ${usd(limit)} limit is used.` }
  return { title: 'Spending limit reached', body: `Building is paused until next month or a higher limit. Published apps can use up to ${usd(OVERAGE_APP_RESERVE)} more.` }
}
