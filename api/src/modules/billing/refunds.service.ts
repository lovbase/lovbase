import type { WorkspaceId } from '../workspaces/workspace.types'
import { FIRST_OWNER } from '../workspaces/workspaces.service'
import { Injectable } from '../../di'
import { Stripe } from 'stripe'
import { InjectPool, type Pool, type PoolClient } from '../../database/pool.provider'
import { bool, isoIn, json, NOW, nowPlus } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { ConfigService } from '../../config/config.service'
import { DomainError } from '../../common/errors'
import { JobQueueService } from '../jobs/job-queue.service'
import { refreshWallet } from '../credits/wallet'
import { STRIPE_API_VERSION } from './stripe-contract'
import { packOf } from '@lovbase/core/plans'

const idOf = (v: string | { id: string } | null | undefined) => typeof v === 'string' ? v : v?.id
export const REFUND_EVENTS = new Set(['charge.refunded', 'refund.created', 'refund.updated', 'charge.dispute.created', 'charge.dispute.closed'])
class Review extends Error {}
export type ChargeFacts = { charge: Stripe.Charge; refunds: Stripe.Refund[] }

/** Inbox/outbox: no remote call is required to acknowledge a verified refund webhook. */
/** Who to write to about workspace `w`. */
const OWNER_EMAIL = `(SELECT email FROM "user" WHERE id=${FIRST_OWNER})`

@Injectable()
export class RefundsService {
  private client?: Stripe
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly cfg: ConfigService,
    private readonly schema: SchemaService,
    private readonly queues: JobQueueService,
  ) {}

  private get stripe() {
    return this.client ??= new Stripe(this.cfg.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 2, timeout: 20_000 })
  }

  private async transaction<T>(fn: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect()
    try { await db.query('BEGIN'); const result = await fn(db); await db.query('COMMIT'); return result }
    catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error }
    finally { db.release() }
  }

  private async action(db: PoolClient, key: string, kind: string, workspaceId: WorkspaceId | null, payload: object) {
    await db.query(`INSERT INTO lb_billing_actions(action_key,kind,workspace_id,payload) VALUES($1,$2,$3,$4)
      ON CONFLICT DO NOTHING`, [key, kind, workspaceId, JSON.stringify(payload)])
  }

  async accept(event: Stripe.Event) {
    await this.schema.ready()
    if (!this.cfg.billingEnabled || event.livemode !== (this.cfg.env.STRIPE_MODE === 'live')) throw new DomainError('Webhook mode mismatch')
    if (!REFUND_EVENTS.has(event.type)) return false
    const object = event.data.object as { id: string }
    // The persisted inbox is worked by the maintenance tick (`retry`, every minute): the receipt
    // itself never waits on Stripe.
    return this.transaction(async db => {
      const r = await db.query(`INSERT INTO lb_billing_events(id,type) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type])
      if (!r.rowCount) return false
      await this.action(db, `event:${event.id}`, 'refund_event', null, {
        id: object.id, type: event.type, account: this.cfg.env.STRIPE_ACCOUNT_ID, mode: this.cfg.env.STRIPE_MODE,
      })
      return true
    })
  }

  /** Paginate: charge.refunds contains only a truncated preview. Ignore pending/failed refunds. */
  async facts(chargeId: string, stripe: Stripe = this.stripe): Promise<ChargeFacts> {
    const charge = await stripe.charges.retrieve(chargeId)
    if (charge.livemode !== (this.cfg.env.STRIPE_MODE === 'live') || !charge.paid || charge.currency !== 'usd' || charge.amount <= 0)
      throw new Review('Charge mode, currency or payment status needs review')
    const refunds: Stripe.Refund[] = []
    let after: string | undefined
    do {
      const page = await stripe.refunds.list({ charge: charge.id, limit: 100, ...(after ? { starting_after: after } : {}) })
      refunds.push(...page.data)
      if (!page.has_more) break
      after = page.data.at(-1)?.id
      if (!after) throw new Error('Invalid refund pagination')
    } while (after)
    for (const refund of refunds) {
      if (idOf(refund.charge) !== charge.id || refund.currency !== 'usd')
        throw new Review('Refund does not match charge')
    }
    const successful = refunds.filter(r => r.status === 'succeeded').reduce((sum, r) => sum + r.amount, 0)
    if (successful > charge.amount) throw new Review('Refund total exceeds original payment')
    // A concurrent refund may have changed Stripe between reads. Retry the complete snapshot.
    if (successful !== charge.amount_refunded) throw new Error('Refund snapshot changed; retry')
    return { charge, refunds }
  }

  /** Called inside the caller's transaction, including when a refunded Checkout arrives late. */
  async applyPackFacts(db: PoolClient, workspaceId: WorkspaceId, facts: ChargeFacts) {
    const { charge, refunds } = facts
    const cumulative = refunds.filter(r => r.status === 'succeeded').reduce((sum, r) => sum + r.amount, 0)
    await this.recordFacts(db, workspaceId, facts)
    const grants = await db.query(`SELECT g.*,l.id AS lot_id,l.remaining,l.revoked,l.credits AS lot_credits
      FROM lb_credit_grants g LEFT JOIN lb_wallet_lots l ON l.grant_id=g.id
      WHERE g.workspace_id=$1 AND (g.stripe_charge_id=$2 OR g.stripe_payment_intent_id=$3)`, [workspaceId, charge.id, idOf(charge.payment_intent) ?? null])
    if (!grants.rowCount) return false
    if (grants.rowCount !== 1) throw new Review('Ambiguous purchase association')
    const grant = grants.rows[0]
    if (!grant.lot_id || grant.source !== 'purchase' || grant.lot_credits !== grant.credits
      || grant.stripe_charge_id !== charge.id || Math.round(Number(grant.amount_usd) * 100) !== charge.amount
      || grant.stripe_account_id !== this.cfg.env.STRIPE_ACCOUNT_ID || grant.stripe_mode !== this.cfg.env.STRIPE_MODE)
      throw new Review('Historical purchase has no verified payment/remaining-credit association')
    const target = Math.min(grant.credits, Number(BigInt(grant.credits) * BigInt(cumulative) / BigInt(charge.amount)))
    // Monotonic target makes out-of-order snapshots harmless; transactions are serialized.
    const processed = await db.query('SELECT coalesce(max(target_credits),0) AS target FROM lb_credit_reversals WHERE grant_id=$1', [grant.id])
    const delta = Math.max(0, target - processed.rows[0].target)
    if (!delta) return true
    const refund = refunds.filter(r => r.status === 'succeeded').toSorted((a, b) => b.created - a.created || b.id.localeCompare(a.id))[0]
    const unused = Math.min(delta, grant.remaining), debt = delta - unused
    const reversal = await db.query(`INSERT INTO lb_credit_reversals
      (workspace_id,refund_id,grant_id,granted_credits,target_credits,revoked_unused_credits,used_credits,debt_credits)
      VALUES($1,$2,$3,$4,$5,$6,$7,$7) RETURNING id`, [workspaceId, refund.id, grant.id, grant.credits, target, unused, debt])
    await db.query('UPDATE lb_wallet_lots SET remaining=remaining-$2,revoked=revoked+$2 WHERE id=$1', [grant.lot_id, unused])
    if (debt) {
      await db.query(`INSERT INTO lb_credit_debt_entries(entry_key,workspace_id,delta,reversal_id,reason)
        VALUES($1,$2,$3,$4,'refunded purchased credits already used')`, [`reversal:${reversal.rows[0].id}`, workspaceId, debt, reversal.rows[0].id])
      await db.query('UPDATE lb_workspaces SET credit_debt=credit_debt+$2 WHERE id=$1', [workspaceId, debt])
    }
    await refreshWallet(db, workspaceId)
    return true
  }

  private async recordFacts(db: PoolClient, workspaceId: WorkspaceId | null, facts: ChargeFacts) {
    for (const refund of facts.refunds) {
      await db.query(`INSERT INTO lb_billing_refunds(stripe_refund_id,stripe_charge_id,stripe_payment_intent_id,
        stripe_account_id,stripe_mode,workspace_id,amount_cents,original_amount_cents,cumulative_refunded_cents,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(stripe_refund_id) DO UPDATE SET
        status=CASE WHEN lb_billing_refunds.status='succeeded' THEN 'succeeded' ELSE excluded.status END,
        workspace_id=coalesce(lb_billing_refunds.workspace_id,excluded.workspace_id),
        cumulative_refunded_cents=max(lb_billing_refunds.cumulative_refunded_cents,excluded.cumulative_refunded_cents),updated_at=${NOW}`,
      [refund.id, facts.charge.id, idOf(facts.charge.payment_intent) ?? null, this.cfg.env.STRIPE_ACCOUNT_ID,
        this.cfg.env.STRIPE_MODE, workspaceId, refund.amount, facts.charge.amount, facts.charge.amount_refunded, refund.status ?? 'unknown'])
    }
  }

  private async invoiceFor(charge: Stripe.Charge) {
    const pi = idOf(charge.payment_intent)
    if (!pi) throw new Review('Charge has no PaymentIntent; manual association required')
    const payments = await this.stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: pi }, status: 'paid', limit: 100 })
    if (payments.has_more || payments.data.length !== 1 || payments.data[0].amount_paid !== charge.amount)
      throw new Review('Payment cannot be uniquely associated with a full subscription invoice')
    const invoice = await this.stripe.invoices.retrieve(idOf(payments.data[0].invoice)!)
    const subscriptionId = idOf(invoice.parent?.subscription_details?.subscription)
    if (idOf(invoice.customer) !== idOf(charge.customer) || invoice.livemode !== charge.livemode || invoice.currency !== 'usd'
      || invoice.amount_paid !== charge.amount || !subscriptionId) throw new Review('Invoice association needs review')
    const sub = await this.stripe.subscriptions.retrieve(subscriptionId)
    if (idOf(sub.customer) !== idOf(charge.customer) || sub.livemode !== charge.livemode || sub.items.data.length !== 1
      || ![this.cfg.stripePriceId('pro', false), this.cfg.stripePriceId('pro', true)].includes(sub.items.data[0].price.id))
      throw new Review('Invoice is not a supported Pro subscription')
    return { invoiceId: invoice.id, subscriptionId }
  }

  private async revokePro(db: PoolClient, workspaceId: WorkspaceId, chargeId: string, invoiceId: string, subId: string, reason: string) {
    await db.query(`INSERT INTO lb_subscription_revocations(subscription_id,workspace_id,invoice_id,charge_id,reason)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [subId, workspaceId, invoiceId, chargeId, reason])
    // A refund for an old subscription must not revoke a replacement subscription or manual Business.
    const revoked = await db.query(`UPDATE lb_workspaces SET plan='free',stripe_paid_until=${NOW},stripe_status='canceled',
      stripe_entitlement_revoked_at=${NOW},stripe_cancel_at_period_end=0
      WHERE id=$1 AND stripe_subscription_id=$2 AND plan<>'business'`, [workspaceId, subId])
    // Money went back in full, so the month's usage past the plan is not collected either.
    if (revoked.rowCount) await db.query(`UPDATE lb_overage SET status='waived',updated_at=${NOW} WHERE workspace_id=$1 AND status='open'`, [workspaceId])
    await this.action(db, `cancel:${subId}`, 'cancel_subscription', workspaceId, { subscriptionId: subId })
    await this.action(db, `queue:${subId}`, 'refresh_queue', workspaceId, {})
  }

  private async processEvent(payload: { id: string; type: string; account: string; mode: string }, actionKey: string) {
    if (payload.account !== this.cfg.env.STRIPE_ACCOUNT_ID || payload.mode !== this.cfg.env.STRIPE_MODE)
      throw new Review('Action belongs to another Stripe account or mode')
    const account = await this.stripe.accounts.retrieve(null)
    if (account.id !== payload.account) throw new Review('Stripe account mismatch')
    let chargeId = payload.id
    let dispute: Stripe.Dispute | undefined
    if (payload.type.startsWith('refund.')) {
      const refund = await this.stripe.refunds.retrieve(payload.id)
      chargeId = idOf(refund.charge) ?? ''
    } else if (payload.type.startsWith('charge.dispute.')) {
      dispute = await this.stripe.disputes.retrieve(payload.id)
      if (dispute.livemode !== (payload.mode === 'live')) throw new Review('Dispute mode mismatch')
      chargeId = idOf(dispute.charge) ?? ''
    }
    if (!chargeId) throw new Review('No associated charge')
    const facts = await this.facts(chargeId)
    const found = await this.pool.query('SELECT * FROM lb_workspaces WHERE stripe_customer_id=$1', [idOf(facts.charge.customer) ?? null])
    const row = found.rows[0]
    if (!row || row.stripe_account_id !== payload.account || row.stripe_mode !== payload.mode) {
      await this.transaction(db => this.recordFacts(db, null, facts))
      throw new Review('No verified local customer association')
    }
    await this.transaction(async db => {
      await this.recordFacts(db, row.id, facts)
      await db.query('UPDATE lb_billing_actions SET workspace_id=$2 WHERE action_key=$1', [actionKey, row.id])
    })
    // Resolve network state before opening a DB transaction; the durable outbox retries failures.
    const pack = await this.pool.query(`SELECT id FROM lb_credit_grants WHERE workspace_id=$1 AND
      (stripe_charge_id=$2 OR stripe_payment_intent_id=$3)`, [row.id, chargeId, idOf(facts.charge.payment_intent) ?? null])
    let invoice: { invoiceId: string; subscriptionId: string } | undefined, review: string | undefined
    if (!pack.rowCount) {
      try { invoice = await this.invoiceFor(facts.charge) }
      catch (error) {
        if (!(error instanceof Review)) throw error
        const pi = idOf(facts.charge.payment_intent)
        if (pi) {
          const checkouts = await this.stripe.checkout.sessions.list({ payment_intent: pi, limit: 2 })
          const checkout = !checkouts.has_more && checkouts.data.length === 1 ? checkouts.data[0] : undefined
          if (checkout?.mode === 'payment' && checkout.payment_status === 'paid' && checkout.metadata?.workspaceId === row.id && packOf(checkout.metadata?.target ?? '')) {
            const historical = await this.pool.query('SELECT id FROM lb_credit_grants WHERE ref=$1', [checkout.id])
            // A refund can arrive before the paid Checkout. Let that webhook establish provenance,
            // then retry automatically; an existing unassociated historical grant still needs review.
            if (!historical.rowCount) throw new Error('Waiting for the paid Checkout receipt')
          }
        }
        review = error.message
      }
    }
    // Serialized with every other wallet transaction: no per-workspace or per-charge lock is needed.
    await this.transaction(async db => {
      await this.recordFacts(db, row.id, facts)
      if (pack.rowCount) {
        try { await this.applyPackFacts(db, row.id, facts) }
        catch (error) { if (error instanceof Review) review = error.message; else throw error }
      } else if (invoice && (facts.charge.amount_refunded === facts.charge.amount || dispute?.status === 'lost')) {
        await this.revokePro(db, row.id, chargeId, invoice.invoiceId, invoice.subscriptionId, dispute?.status === 'lost' ? 'dispute_lost' : 'full_refund')
      }
    })
    if (review) throw new Review(review)
    if (dispute) throw new Review(`Dispute ${dispute.status}; ${dispute.status === 'lost' && invoice ? 'Pro revoked; ' : ''}review financial outcome separately; no refund amount invented`)
  }

  /** Lease/version prevents another worker's completion from overwriting a reclaimed action. */
  async retry(limit = 100) {
    await this.schema.ready()
    if (!this.cfg.billingEnabled) return
    if (bool((await this.pool.query('SELECT paused FROM lb_billing_control WHERE id=1')).rows[0]?.paused)) return
    for (let i = 0; i < limit; i++) {
      // One statement claims one action; statements are serialized, so two workers never claim the same one.
      const r = await this.pool.query(`UPDATE lb_billing_actions SET status='running',lease_until=${nowPlus('+5 minutes')},
        version=version+1,attempts=attempts+1,updated_at=${NOW} WHERE action_key=(
          SELECT action_key FROM lb_billing_actions WHERE
          (status='pending' AND available_at<=${NOW}) OR (status='running' AND lease_until<${NOW})
          ORDER BY created_at,action_key LIMIT 1) RETURNING *`)
      const action = r.rows[0] ? { ...r.rows[0], payload: json<any>(r.rows[0].payload, {}) } : undefined
      if (!action) break
      try {
        if (action.kind === 'refund_event') await this.processEvent(action.payload, action.action_key)
        else if (action.kind === 'cancel_subscription') {
          const sub = await this.stripe.subscriptions.retrieve(action.payload.subscriptionId)
          const binding = (await this.pool.query('SELECT stripe_customer_id,stripe_account_id,stripe_mode FROM lb_workspaces WHERE id=$1', [action.workspace_id])).rows[0]
          const account = await this.stripe.accounts.retrieve(null)
          if (account.id !== this.cfg.env.STRIPE_ACCOUNT_ID || binding?.stripe_account_id !== account.id || binding?.stripe_mode !== this.cfg.env.STRIPE_MODE
            || idOf(sub.customer) !== binding?.stripe_customer_id
            || sub.livemode !== (this.cfg.env.STRIPE_MODE === 'live')) throw new Review('Subscription cancellation association mismatch')
          if (!['canceled', 'incomplete_expired'].includes(sub.status)) await this.stripe.subscriptions.cancel(sub.id, { prorate: false, invoice_now: false })
        } else if (action.kind === 'revoke_direct') {
          // Direct database connections no longer exist; actions queued before their removal finish as no-ops.
        }
        else if (action.kind === 'refresh_queue') await this.queues.refreshPriorities()
        else throw new Review('Unknown billing action')
        await this.pool.query(`UPDATE lb_billing_actions SET status='complete',lease_until=null,review_reason=null,updated_at=${NOW}
          WHERE action_key=$1 AND version=$2`, [action.action_key, action.version])
      } catch (error) {
        const review = error instanceof Review || action.attempts >= 20
        await this.pool.query(`UPDATE lb_billing_actions SET status=$3,lease_until=null,review_reason=$4,
          available_at=$5,updated_at=${NOW} WHERE action_key=$1 AND version=$2`,
        [action.action_key, action.version, review ? 'manual_review' : 'pending',
          error instanceof Review ? error.message : 'External service or database unavailable; retry required', isoIn(Math.min(3600, 2 ** Math.min(action.attempts, 12)) * 1000)])
      }
    }
  }

  async overview() {
    await this.schema.ready()
    const [refunds, actions, debts, historical, ledger, audit] = await Promise.all([
      this.pool.query(`SELECT f.*,${OWNER_EMAIL} AS email,g.credits AS purchased_credits,
        (SELECT coalesce(sum(revoked_unused_credits),0) FROM lb_credit_reversals WHERE grant_id=g.id) AS revoked,
        (SELECT coalesce(sum(debt_credits),0) FROM lb_credit_reversals WHERE grant_id=g.id) AS debt_created,
        l.consumed,l.debt_settled,s.subscription_id AS revoked_subscription
        FROM lb_billing_refunds f LEFT JOIN lb_workspaces w ON w.id=f.workspace_id
        LEFT JOIN lb_credit_grants g ON g.stripe_charge_id=f.stripe_charge_id
        LEFT JOIN lb_wallet_lots l ON l.grant_id=g.id
        LEFT JOIN lb_subscription_revocations s ON s.charge_id=f.stripe_charge_id
        ORDER BY f.updated_at DESC LIMIT 100`),
      this.pool.query(`SELECT action_key,kind,workspace_id,status,attempts,review_reason,created_at,updated_at
        FROM lb_billing_actions ORDER BY CASE status WHEN 'manual_review' THEN 0 WHEN 'pending' THEN 1 WHEN 'running' THEN 2 ELSE 3 END,updated_at DESC LIMIT 100`),
      this.pool.query(`SELECT w.id,${OWNER_EMAIL} AS email,w.credit_debt,w.paid_credit_locked FROM lb_workspaces w WHERE credit_debt>0 ORDER BY email`),
      this.pool.query(`SELECT CAST(g.id AS TEXT) AS id,g.workspace_id,${OWNER_EMAIL} AS email,g.ref,g.credits,g.amount_usd,g.created_at
        FROM lb_credit_grants g JOIN lb_workspaces w ON w.id=g.workspace_id
        LEFT JOIN lb_wallet_lots l ON l.grant_id=g.id
        WHERE g.source='purchase' AND (g.stripe_charge_id IS NULL OR l.id IS NULL) ORDER BY g.created_at, g.rowid LIMIT 100`),
      this.pool.query(`SELECT d.entry_key,d.workspace_id,${OWNER_EMAIL} AS email,d.delta,d.actor,d.reason,d.created_at
        FROM lb_credit_debt_entries d LEFT JOIN lb_workspaces w ON w.id=d.workspace_id ORDER BY d.created_at DESC, d.rowid DESC LIMIT 100`),
      this.pool.query(`SELECT action_key,actor,operation,reason,created_at FROM lb_billing_admin_audit ORDER BY created_at DESC, rowid DESC LIMIT 100`),
    ])
    // RPC-safe values; do not expose event payloads or credentials.
    for (const d of debts.rows) d.paid_credit_locked = bool(d.paid_credit_locked)
    // amount_usd stays the decimal string Postgres returned for numeric(12,2).
    for (const g of historical.rows) g.amount_usd = Number(g.amount_usd).toFixed(2)
    return JSON.parse(JSON.stringify({ refunds: refunds.rows, actions: actions.rows, debts: debts.rows, historical: historical.rows, ledger: ledger.rows, audit: audit.rows })) as {
      refunds: Array<{ stripe_refund_id: string; stripe_charge_id: string; email: string | null; amount_cents: number; original_amount_cents: number; cumulative_refunded_cents: number; status: string; purchased_credits: number | null; revoked: number; debt_created: number; consumed: number | null; debt_settled: number | null; revoked_subscription: string | null; created_at: string }>
      actions: Array<{ action_key: string; kind: string; workspace_id: string | null; status: string; attempts: number; review_reason: string | null; updated_at: string }>
      debts: Array<{ id: string; email: string | null; credit_debt: number; paid_credit_locked: boolean }>
      historical: Array<{ id: string; workspace_id: string; email: string | null; ref: string | null; credits: number; amount_usd: string; created_at: string }>
      ledger: Array<{ entry_key: string; workspace_id: string; email: string | null; delta: number; actor: string | null; reason: string; created_at: string }>
      audit: Array<{ action_key: string; actor: string; operation: string; reason: string; created_at: string }>
    }
  }

  async retryReviewed(actionKey: string, actor: string, reason: string) {
    await this.schema.ready()
    if (!reason.trim()) throw new DomainError('Review reason required')
    await this.transaction(async db => {
      const r = await db.query(`UPDATE lb_billing_actions SET status='pending',attempts=0,available_at=${NOW},version=version+1,
        review_reason=null,updated_at=${NOW} WHERE action_key=$1 AND status IN ('manual_review','pending') RETURNING action_key`, [actionKey])
      if (!r.rowCount) throw new DomainError('Action is complete or currently running')
      await db.query(`INSERT INTO lb_billing_admin_audit(action_key,actor,operation,reason) VALUES($1,$2,'retry',$3)`, [actionKey, actor, reason.slice(0, 500)])
    })
  }

  async forgiveDebt(workspaceId: WorkspaceId, amount: number, key: string, actor: string, reason: string) {
    await this.schema.ready()
    if (!Number.isSafeInteger(amount) || amount <= 0 || !reason.trim()) throw new DomainError('Positive credits and review reason required')
    await this.transaction(async db => {
      if (bool((await db.query('SELECT paused FROM lb_billing_control WHERE id=1')).rows[0]?.paused)) throw new DomainError('Billing maintenance: wallet changes are paused')
      const u = await db.query('SELECT credit_debt FROM lb_workspaces WHERE id=$1', [workspaceId])
      if ((await db.query('SELECT entry_key FROM lb_credit_debt_entries WHERE entry_key=$1', [`admin:${key}`])).rowCount) return
      if (!u.rows[0] || amount > u.rows[0].credit_debt) throw new DomainError('Adjustment exceeds outstanding debt')
      await db.query(`INSERT INTO lb_credit_debt_entries(entry_key,workspace_id,delta,actor,reason) VALUES($1,$2,$3,$4,$5)`, [`admin:${key}`, workspaceId, -amount, actor, reason.slice(0, 500)])
      await db.query('UPDATE lb_workspaces SET credit_debt=credit_debt-$2,paid_credit_locked=((credit_debt-$2)>0) WHERE id=$1', [workspaceId, amount])
    })
  }
}
