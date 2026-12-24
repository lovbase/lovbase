import type { WorkspaceId } from '../workspaces/workspace.types'
import { JobQueueService } from '../jobs/job-queue.service'
import { billingReturnPath } from '@lovbase/core/entitlements'
import { Injectable, Optional } from '../../di'
import { Logger } from '../../common/logger'
import { RefundsService, REFUND_EVENTS, type ChargeFacts } from './refunds.service'
import { randomUUID } from 'node:crypto'
import { addWalletGrant, walletReady } from '../credits/wallet'
import { priceMatches, STRIPE_API_VERSION, STRIPE_EVENTS } from './stripe-contract'
import { Stripe } from 'stripe'
import { usd } from '@lovbase/core/billing'
import { OVERAGE_APP_RESERVE, OVERAGE_DEFAULT_LIMIT, PLANS, packOf, type Plan } from '@lovbase/core/plans'
import { OverageService } from './overage.service'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool, type PoolClient, type Queryable } from '../../database/pool.provider'
import { bool, date, iso, isoIn, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { DomainError, NotFound } from '../../common/errors'

export class BillingDisabled extends DomainError {
  readonly status = 501
  constructor() { super('Payments are not configured yet') }
}

const idOf = (value: string | { id: string } | null | undefined) => typeof value === 'string' ? value : value?.id
const terminal = new Set(['canceled', 'incomplete_expired'])
/** How long a billing lease is held at most, and how long a second request waits for one. */
const LEASE_MS = 120_000, LEASE_WAIT_MS = 60_000
/** Workspace fields a webhook's Stripe reads are judged against; a change meanwhile means retry. */
const SNAPSHOT = ['plan', 'stripe_customer_id', 'stripe_account_id', 'stripe_mode', 'stripe_subscription_id', 'stripe_paid_start', 'stripe_paid_until']
/**
 * Marks a subscription whose checkout stated the terms of usage billing below. Only such a one
 * starts with a spending limit; anyone who subscribed before stays at none until they choose it.
 */
const USAGE_TERMS = '1'
const USAGE_NOTICE = `Includes ${usd(PLANS.pro.credits)} of usage a month. Usage past that is billed monthly, up to ${usd(OVERAGE_DEFAULT_LIMIT)}, plus at most ${usd(OVERAGE_APP_RESERVE)} to keep your published apps running. Change the limit or turn it off in Settings at any time.`
type PackPayment = { pack: NonNullable<ReturnType<typeof packOf>>; paymentIntentId: string; chargeId: string; facts: ChargeFacts }

@Injectable()
export class BillingService {
  private client: Stripe | undefined
  /**
   * The Stripe account was checked and is ours. The outcome, never the promise: in a Worker a promise
   * dies with the request that started it, and a buyer closing the page mid-check would block
   * every later payment of the isolate.
   */
  private identified = false
  private readonly log = new Logger('billing')

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly cfg: ConfigService,
    private readonly schema: SchemaService,
    private readonly queues: JobQueueService,
    @Optional() private refunds?: RefundsService,
    @Optional() private readonly overage?: OverageService,
  ) {}

  private get refundService() { return this.refunds ??= new RefundsService(this.pool, this.cfg, this.schema, this.queues) }

  get enabled() { return this.cfg.billingEnabled }
  private get stripe(): Stripe {
    if (!this.enabled) throw new BillingDisabled()
    return this.client ??= new Stripe(this.cfg.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 2, timeout: 20_000 })
  }

  private async assertIdentity() {
    await this.schema.ready()
    const control = await this.pool.query('SELECT paused FROM lb_billing_control WHERE id=1')
    if (bool(control.rows[0]?.paused)) throw new BillingDisabled()
    if (this.identified) return
    const account = await this.stripe.accounts.retrieve(null)
    if (account.id !== this.cfg.env.STRIPE_ACCOUNT_ID || (this.cfg.env.STRIPE_MODE === 'live' && !account.charges_enabled))
      throw new DomainError('Stripe account is not ready or does not match configuration')
    this.identified = true
  }

  private async assertBinding(row: Record<string, any>) {
    await this.assertIdentity()
    if (row.stripe_customer_id && (row.stripe_account_id !== this.cfg.env.STRIPE_ACCOUNT_ID || row.stripe_mode !== this.cfg.env.STRIPE_MODE))
      throw new DomainError('Stripe account/mode mismatch; billing migration is required')
  }

  get availability() {
    return {
      enabled: this.enabled,
      monthly: this.enabled && !!this.cfg.stripePriceId('pro', false),
      yearly: this.enabled && !!this.cfg.stripePriceId('pro', true),
    }
  }

  /**
   * Serializes checkout creation and webhook application for one customer across every process,
   * without holding a database transaction: the platform database serves one transaction at a
   * time, so nothing here may keep one open while Stripe answers. A lease row stands in for the
   * old advisory lock; it expires on its own if the process holding it dies.
   */
  private async withLease<T>(workspaceId: WorkspaceId, fn: (row: Record<string, any>) => Promise<T>): Promise<T> {
    await this.schema.ready()
    const key = `billing:${workspaceId}`, owner = randomUUID(), deadline = Date.now() + LEASE_WAIT_MS
    for (;;) {
      const claimed = await this.pool.query(`INSERT INTO lb_billing_leases(key,owner,until) VALUES($1,$2,$3)
        ON CONFLICT(key) DO UPDATE SET owner=excluded.owner,until=excluded.until WHERE lb_billing_leases.until<$4
        RETURNING owner`, [key, owner, isoIn(LEASE_MS), iso()])
      if (claimed.rows[0]?.owner === owner) break
      if (Date.now() > deadline) throw new DomainError('Billing is busy for this workspace; try again')
      await new Promise(resolve => setTimeout(resolve, 25 + Math.random() * 75))
    }
    try {
      const r = await this.pool.query('SELECT * FROM lb_workspaces WHERE id=$1', [workspaceId])
      if (!r.rows[0]) throw new NotFound('Workspace not found')
      return await fn(r.rows[0])
    } finally {
      await this.pool.query('DELETE FROM lb_billing_leases WHERE key=$1 AND owner=$2', [key, owner]).catch(() => {})
    }
  }

  /** A short transaction for the database writes that follow the Stripe reads. No network inside. */
  private async transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect()
    try {
      await db.query('BEGIN')
      const result = await fn(db)
      await db.query('COMMIT')
      return result
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { db.release() }
  }

  private async customerFor(row: Record<string, any>, email: string): Promise<string> {
    await this.assertBinding(row)
    if (row.stripe_customer_id) return row.stripe_customer_id
    // The idempotency key makes a repeated create (another process, a retry) return the same customer.
    const customer = await this.stripe.customers.create(
      { email, metadata: { workspaceId: row.id } },
      { idempotencyKey: `lovbase-customer-${this.cfg.env.STRIPE_ACCOUNT_ID}-${this.cfg.env.STRIPE_MODE}-${row.id}` },
    )
    await this.pool.query('UPDATE lb_workspaces SET stripe_customer_id=$2,stripe_account_id=$3,stripe_mode=$4 WHERE id=$1 AND stripe_customer_id IS NULL',
      [row.id, customer.id, this.cfg.env.STRIPE_ACCOUNT_ID, this.cfg.env.STRIPE_MODE])
    const stored = await this.pool.query('SELECT stripe_customer_id FROM lb_workspaces WHERE id=$1', [row.id])
    if (stored.rows[0]?.stripe_customer_id !== customer.id) throw new DomainError('Billing account changed; try again')
    return customer.id
  }

  /** The frontend price and Stripe's actual charge must agree before we send anyone to pay. */
  private async validatePrice(priceId: string, amount: number, interval?: 'month' | 'year') {
    if (!priceId) throw new DomainError('This payment option is not configured yet')
    const price = await this.stripe.prices.retrieve(priceId)
    if (!priceMatches(price, this.cfg.env.STRIPE_MODE === 'live', Math.round(amount * 100), interval))
      throw new DomainError('Stripe price does not match the advertised price; contact support')
  }

  /** `email` is the paying owner's: Stripe sends the receipts there until they change it. */
  async checkoutUrl(workspaceId: WorkspaceId, email: string, plan: Plan, yearly: boolean, returnPath?: string) {
    if (plan !== 'pro') throw new DomainError('This plan is not available for self-service purchase')
    const price = this.cfg.stripePriceId(plan, yearly)
    await this.validatePrice(price, yearly ? PLANS.pro.yearlyPrice * 12 : PLANS.pro.price, yearly ? 'year' : 'month')
    return this.createCheckout(workspaceId, email, plan, price, yearly, billingReturnPath(returnPath))
  }

  private async createCheckout(workspaceId: WorkspaceId, email: string, target: string, price: string, yearly: boolean, returnPath?: string) {
    return this.withLease(workspaceId, async (row) => {
      const customer = await this.customerFor(row, email)
      const subscriptions = await this.stripe.subscriptions.list({ customer, status: 'all', limit: 100 })
      if (subscriptions.has_more) throw new DomainError('Contact support to manage your subscriptions')
      if (subscriptions.data.some(s => !terminal.has(s.status))) return this.createPortal(customer)
      const open = await this.stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 })
      if (open.has_more) throw new DomainError('Too many pending payments; contact support')
      const expired = new Set<string>()
      // One opened before usage billing did not state its terms, so it is replaced, not reused.
      for (const matching of open.data.filter(s => s.mode === 'subscription' && s.metadata?.target === target && s.metadata?.yearly === String(yearly) && s.metadata?.usage === USAGE_TERMS && (s.metadata?.returnPath ?? '') === (returnPath ?? '') && s.url)) {
        const lines = await this.stripe.checkout.sessions.listLineItems(matching.id, { limit: 2 })
        if (!lines.has_more && lines.data.length === 1 && lines.data[0].price?.id === price && lines.data[0].quantity === 1) {
          await this.recordCheckout(this.pool, matching, workspaceId, target, yearly)
          return matching.url!
        }
        await this.stripe.checkout.sessions.expire(matching.id)
        expired.add(matching.id)
      }
      // A user can switch the billing toggle after opening Checkout. Expire the previous
      // subscription session so paying two tabs cannot create two subscriptions.
      for (const session of open.data.filter(s => s.mode === 'subscription' && !expired.has(s.id))) await this.stripe.checkout.sessions.expire(session.id)
      const session = await this.stripe.checkout.sessions.create({
        mode: 'subscription', customer, line_items: [{ price, quantity: 1 }], allowed_payment_method_types: ['card'],
        success_url: `${this.cfg.billingOrigin}${returnPath ?? '/settings'}${returnPath?.includes('?') ? '&' : '?'}checkout={CHECKOUT_SESSION_ID}`,
        cancel_url: returnPath ? `${this.cfg.billingOrigin}${returnPath}${returnPath.includes('?') ? '&' : '?'}canceled=1` : `${this.cfg.billingOrigin}/pricing?canceled=1`,
        metadata: { workspaceId, target, yearly: String(yearly), usage: USAGE_TERMS, returnPath: returnPath ?? '' },
        subscription_data: { metadata: { workspaceId, plan: 'pro', usage: USAGE_TERMS } },
        custom_text: { submit: { message: USAGE_NOTICE } },
      })
      if (!session.url) throw new Error('Stripe did not return a Checkout URL')
      await this.recordCheckout(this.pool, session, workspaceId, target, yearly)
      return session.url
    })
  }

  private async recordCheckout(db: Queryable, session: Stripe.Checkout.Session, workspaceId: WorkspaceId, target: string, yearly: boolean) {
    await db.query(`INSERT INTO lb_checkout_sessions(id,workspace_id,kind,target,yearly)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING`, [session.id, workspaceId, session.mode, target, yearly])
  }

  private async createPortal(customer: string) {
    const session = await this.stripe.billingPortal.sessions.create({
      customer, return_url: `${this.cfg.billingOrigin}/settings`,
      ...(this.cfg.env.STRIPE_PORTAL_CONFIGURATION ? { configuration: this.cfg.env.STRIPE_PORTAL_CONFIGURATION } : {}),
    })
    return session.url
  }

  async portalUrl(workspaceId: WorkspaceId) {
    await this.schema.ready()
    const r = await this.pool.query('SELECT stripe_customer_id,stripe_account_id,stripe_mode FROM lb_workspaces WHERE id=$1', [workspaceId])
    if (!r.rows[0]?.stripe_customer_id) throw new NotFound('No billing account yet')
    await this.assertBinding(r.rows[0])
    return this.createPortal(r.rows[0].stripe_customer_id)
  }

  async subscriptionOf(workspaceId: WorkspaceId) {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT stripe_customer_id, stripe_subscription_id, stripe_status, stripe_interval,
      stripe_paid_until, stripe_cancel_at_period_end FROM lb_workspaces WHERE id=$1`, [workspaceId])
    const row = r.rows[0]
    return {
      hasCustomer: !!row?.stripe_customer_id, id: row?.stripe_subscription_id as string | null,
      status: (row?.stripe_status ?? null) as string | null, interval: (row?.stripe_interval ?? null) as 'month' | 'year' | null,
      paidUntil: date(row?.stripe_paid_until)?.toISOString() ?? null,
      cancelAtPeriodEnd: bool(row?.stripe_cancel_at_period_end),
    }
  }

  /** For anyone in the workspace that paid: the page they return to may show another one. */
  async checkoutStatus(userId: string, sessionId: string): Promise<{
    status: 'pending' | 'complete' | 'failed'
    kind: 'subscription' | 'payment'
    target: string
    yearly: boolean
  }> {
    await this.schema.ready()
    const r = await this.pool.query('SELECT status, kind, target, yearly FROM lb_checkout_sessions WHERE id=$1 AND workspace_id IN (SELECT workspace_id FROM lb_workspace_members WHERE user_id=$2)', [sessionId, userId])
    if (!r.rows[0]) throw new NotFound('Payment not found')
    return {
      status: r.rows[0].status,
      kind: r.rows[0].kind,
      target: r.rows[0].target,
      yearly: bool(r.rows[0].yearly),
    }
  }

  async parseWebhook(payload: Buffer, header: string | string[] | undefined): Promise<Stripe.Event> {
    if (!this.cfg.env.STRIPE_WEBHOOK_SECRET) throw new BillingDisabled()
    const event = await this.stripe.webhooks.constructEventAsync(payload, header ?? '', this.cfg.env.STRIPE_WEBHOOK_SECRET)
    if (event.livemode !== (this.cfg.env.STRIPE_MODE === 'live')) throw new DomainError('Webhook mode mismatch')
    return event
  }

  /** Re-fetch current Stripe state rather than applying potentially stale event snapshots. */
  async apply(evt: Stripe.Event): Promise<boolean> {
    if (!this.enabled) throw new BillingDisabled()
    if (evt.livemode !== (this.cfg.env.STRIPE_MODE === 'live')) throw new DomainError('Webhook mode mismatch')
    if (!(STRIPE_EVENTS as readonly string[]).includes(evt.type)) return false
    if (REFUND_EVENTS.has(evt.type)) return this.refundService.accept(evt)
    const checkout = evt.type.startsWith('checkout.session.')
    const subscription = !checkout
    const object = evt.data.object as { id: string; customer?: string | { id: string } | null }
    const customer = idOf(object.customer)
    if (!customer) return false
    await this.schema.ready()
    const account = await this.pool.query('SELECT id FROM lb_workspaces WHERE stripe_customer_id=$1', [customer])
    if (!account.rows[0]) return false
    return this.withLease(account.rows[0].id, async (row) => {
      await this.assertBinding(row)
      if ((await this.pool.query('SELECT 1 FROM lb_billing_events WHERE id=$1', [evt.id])).rowCount) return false
      // Everything Stripe has to say is read first; the writes then commit in one short transaction.
      let paid: { session: Stripe.Checkout.Session; target: string; failed: boolean; pack?: PackPayment } | undefined
      if (checkout) {
        const session = await this.stripe.checkout.sessions.retrieve(object.id)
        if (idOf(session.customer) !== customer || session.metadata?.workspaceId !== row.id) throw new DomainError('Payment customer mismatch')
        const target = session.metadata?.target
        if (!target) throw new DomainError('Missing payment product')
        const failed = session.status === 'expired' || (evt.type === 'checkout.session.async_payment_failed' && session.payment_status !== 'paid')
        const pack = !failed && session.mode === 'payment' && session.payment_status === 'paid' ? await this.packPayment(session, target) : undefined
        paid = { session, target, failed, pack }
      }
      const coverage = subscription || checkout ? await this.subscriptionState(row) : undefined
      const pending = await this.pool.query(`SELECT id FROM lb_checkout_sessions
        WHERE workspace_id=$1 AND kind='subscription' AND status='pending' ORDER BY created_at DESC, rowid DESC LIMIT 20`, [row.id])
      const sessions: Stripe.Checkout.Session[] = []
      for (const candidate of pending.rows) sessions.push(await this.stripe.checkout.sessions.retrieve(candidate.id))
      return this.transaction(async db => {
        // What the Stripe reads were judged against must still hold (a refund can revoke Pro meanwhile).
        const fresh = (await db.query('SELECT * FROM lb_workspaces WHERE id=$1', [row.id])).rows[0]
        const revoked = await this.revokedSubscriptions(db, row.id)
        if (!fresh || SNAPSHOT.some(k => fresh[k] !== row[k]) || (coverage && revoked.join() !== coverage.revoked.join()))
          throw new Error('Billing state changed while reading Stripe; retry')
        const inserted = await db.query('INSERT INTO lb_billing_events(id,type) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id', [evt.id, evt.type])
        if (!inserted.rowCount) return false
        if (paid) {
          await this.recordCheckout(db, paid.session, row.id, paid.target, paid.session.metadata?.yearly === 'true')
          if (paid.failed) await db.query("UPDATE lb_checkout_sessions SET status='failed' WHERE id=$1", [paid.session.id])
          else if (paid.pack) await this.grantPack(db, row.id, paid.session, paid.pack)
        }
        if (coverage?.sub) {
          const { sub, start, end, renewed } = coverage
          await db.query(`UPDATE lb_workspaces SET plan='pro', plan_since=coalesce(plan_since,${NOW}),
            stripe_subscription_id=$2, stripe_status=$3, stripe_interval=$4, stripe_paid_start=$5,
            stripe_paid_until=$6, stripe_cancel_at_period_end=$7,stripe_entitlement_revoked_at=null WHERE id=$1 AND plan<>'business'`,
          [row.id, sub.id, sub.status, sub.items.data[0].price.recurring?.interval ?? null, start, end, sub.cancel_at_period_end || !!sub.cancel_at])
          if (renewed) await db.query(`UPDATE lb_workspaces SET stripe_renewed_at=coalesce(stripe_renewed_at,${NOW}) WHERE id=$1`, [row.id])
          // Agreed to at checkout. Never over a choice already made, "off" included.
          if (sub.metadata?.usage === USAGE_TERMS)
            await db.query('UPDATE lb_workspaces SET spend_limit=$2 WHERE id=$1 AND spend_limit IS NULL', [row.id, OVERAGE_DEFAULT_LIMIT])
        }
        for (const session of sessions) {
          const current = await db.query('SELECT stripe_subscription_id, stripe_paid_until FROM lb_workspaces WHERE id=$1', [row.id])
          if (session.status === 'complete' && session.payment_status === 'paid'
            && idOf(session.subscription) === current.rows[0].stripe_subscription_id
            && current.rows[0].stripe_paid_until && date(current.rows[0].stripe_paid_until)! > new Date())
            await db.query("UPDATE lb_checkout_sessions SET status='complete' WHERE id=$1", [session.id])
        }
        await db.query(`INSERT INTO lb_billing_sync(workspace_id) VALUES($1)
          ON CONFLICT(workspace_id) DO UPDATE SET version=lb_billing_sync.version+1,updated_at=${NOW}`, [row.id])
        return true
      })
    }).then(async changed => {
      // The event and the durable work item commit together. Duplicate delivery can retry sync.
      await this.retrySync(account.rows[0].id)
      // Also on a duplicate: a failure here answers Stripe with an error, and the redelivery is the retry.
      if (evt.type.startsWith('invoice.')) await this.overage?.onInvoice(account.rows[0].id, evt.type, object.id)
      return changed
    })
  }

  async retrySync(workspaceId?: string) {
    await this.schema.ready()
    const pending = await this.pool.query(`SELECT workspace_id,version FROM lb_billing_sync
      WHERE ($1 IS NULL OR workspace_id=$1) ORDER BY updated_at LIMIT 100`, [workspaceId ?? null])
    for (const row of pending.rows) {
      try {
        await this.queues.refreshPriorities()
        await this.pool.query('DELETE FROM lb_billing_sync WHERE workspace_id=$1 AND version=$2', [row.workspace_id, row.version])
      } catch {
        await this.pool.query(`UPDATE lb_billing_sync SET attempts=attempts+1,updated_at=${NOW} WHERE workspace_id=$1`, [row.workspace_id])
        this.log.warn('Entitlement synchronization pending; durable retry scheduled')
      }
    }
  }

  /** Verifies a paid pack Checkout against Stripe's payment and refund records. Network only. */
  private async packPayment(session: Stripe.Checkout.Session, target: string): Promise<PackPayment> {
    const pack = packOf(target)
    if (!pack || session.currency !== 'usd') throw new DomainError('Unknown credit pack')
    const lines = await this.stripe.checkout.sessions.listLineItems(session.id, { limit: 2 })
    if (lines.has_more || lines.data.length !== 1 || lines.data[0].quantity !== 1 || lines.data[0].price?.id !== this.cfg.stripeCreditPriceId(pack.id))
      throw new DomainError('Payment product mismatch')
    const paymentIntentId = idOf(session.payment_intent)
    if (!paymentIntentId) throw new DomainError('Missing payment association')
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId)
    const chargeId = idOf(pi.latest_charge)
    if (!chargeId || idOf(pi.customer) !== idOf(session.customer)) throw new DomainError('Payment association mismatch')
    const facts = await this.refundService.facts(chargeId, this.stripe)
    if (idOf(facts.charge.customer) !== idOf(session.customer) || idOf(facts.charge.payment_intent) !== paymentIntentId
      || session.amount_total !== facts.charge.amount || facts.charge.amount !== pack.price * 100)
      throw new DomainError('Payment amount or customer mismatch')
    return { pack, paymentIntentId, chargeId, facts }
  }

  /** The pack's credits, inside the caller's transaction. */
  private async grantPack(db: PoolClient, workspaceId: WorkspaceId, session: Stripe.Checkout.Session, { pack, paymentIntentId, chargeId, facts }: PackPayment) {
    await walletReady(db, workspaceId)
    const inserted = await db.query(`INSERT INTO lb_credit_grants(workspace_id,credits,source,amount_usd,ref,note,
      stripe_payment_intent_id,stripe_charge_id,stripe_account_id,stripe_mode)
      VALUES($1,$2,'purchase',$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
    [workspaceId, pack.credits, facts.charge.amount / 100, session.id, `pack ${pack.id}`, paymentIntentId, chargeId, this.cfg.env.STRIPE_ACCOUNT_ID, this.cfg.env.STRIPE_MODE])
    if (inserted.rowCount) await addWalletGrant(db, workspaceId, inserted.rows[0].id, pack.credits, 'purchase')
    // Refund may have reached Stripe before the paid Checkout webhook. No refunded credit is exposed.
    await this.refundService.applyPackFacts(db, workspaceId, facts)
    await db.query("UPDATE lb_checkout_sessions SET status='complete' WHERE id=$1", [session.id])
  }

  private async revokedSubscriptions(db: Queryable, workspaceId: WorkspaceId): Promise<string[]> {
    const r = await db.query('SELECT subscription_id FROM lb_subscription_revocations WHERE workspace_id=$1 ORDER BY subscription_id', [workspaceId])
    return r.rows.map(x => x.subscription_id)
  }

  /** Which subscription covers the workspace and for what paid period, judged from Stripe. Network only. */
  private async subscriptionState(row: Record<string, any>) {
    const revokedList = await this.revokedSubscriptions(this.pool, row.id)
    const subscriptions = await this.stripe.subscriptions.list({ customer: row.stripe_customer_id, status: 'all', limit: 100 })
    if (subscriptions.has_more) throw new DomainError('Too many subscriptions; contact support')
    const revoked = new Set(revokedList)
    const supported = subscriptions.data.filter(s => !revoked.has(s.id) && s.items.data.length === 1 && this.cfg.stripeProPriceIds.includes(s.items.data[0].price.id))
    const candidates = supported.toSorted((a, b) => b.created - a.created)
    let sub = candidates[0]
    if (!sub) return { revoked: revokedList, sub: undefined, start: null, end: null, renewed: false }
    let start: Date | null = null, end: Date | null = null, renewed = false
    // A newer abandoned or unpaid Checkout must not replace an older paid subscription.
    for (const candidate of candidates) {
      const price = candidate.items.data[0].price.id
      const invoices = await this.stripe.invoices.list({ customer: row.stripe_customer_id, subscription: candidate.id, status: 'paid', limit: 1 })
      const invoice = invoices.data[0]
      if (invoice?.status === 'paid') {
        renewed ||= invoice.billing_reason === 'subscription_cycle' && invoice.amount_paid > 0
        const lines = await this.stripe.invoices.listLineItems(invoice.id, { limit: 100 })
        const line = lines.data.find(l => l.pricing?.price_details?.price === price && l.parent?.type === 'subscription_item_details' && !l.parent.subscription_item_details?.proration)
        if (line && line.period.end > line.period.start) {
          start = new Date(line.period.start * 1000)
          end = new Date(line.period.end * 1000)
        }
      }
      // An unpaid renewal never extends the prior term.
      if (row.stripe_subscription_id === candidate.id && row.stripe_paid_until && (!end || date(row.stripe_paid_until)! > end)) {
        start = date(row.stripe_paid_start)
        end = date(row.stripe_paid_until)
      }
      if (end) { sub = candidate; break }
    }
    return { revoked: revokedList, sub, start, end, renewed }
  }
}
