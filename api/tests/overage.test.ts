import { addPerson } from './fixtures/person'
import { personalWorkspace, type WorkspaceId } from '../src/modules/workspaces/workspace.types'
import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { OVERAGE_APP_RESERVE, OVERAGE_DEFAULT_LIMIT, OVERAGE_FIRST_LIMIT, PLANS } from '@lovbase/core/plans'
import { randomUUID } from 'node:crypto'
import type { Stripe } from 'stripe'
import { QuotaExceeded } from '../src/common/errors'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { BillingService } from '../src/modules/billing/billing.service'
import { OverageService } from '../src/modules/billing/overage.service'
import { RefundsService } from '../src/modules/billing/refunds.service'
import { CreditsService } from '../src/modules/credits/credits.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { StorageUsageService } from '../src/modules/limits/storage-usage.service'

const pool = localPool(':memory:')
const cfg = ConfigService.of({
  STRIPE_MODE: 'test', STRIPE_ACCOUNT_ID: 'acct_usage', STRIPE_PORTAL_CONFIGURATION: 'bpc_usage',
  STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture', BETTER_AUTH_URL: 'http://localhost:3008',
  STRIPE_PRICE_PRO_MONTHLY: 'price_month', STRIPE_PRICE_PRO_YEARLY: 'price_year',
  STRIPE_PRICE_CREDITS_SMALL: 'price_small', STRIPE_PRICE_CREDITS_MEDIUM: 'price_medium', STRIPE_PRICE_CREDITS_LARGE: 'price_large',
})
const schema = new SchemaService(pool), credits = new CreditsService(pool, schema)
const limits = new LimitsService(pool, cfg, schema, credits)
const pushed: { userId: string; title: string }[] = []
const push = { notify: async (userId: WorkspaceId, d: { title: string }) => { pushed.push({ userId, title: d.title }) } }
const overage = new OverageService(pool, cfg, schema, push as any)
const queues = { refreshPriorities: async () => {} } as any
const refunds = new RefundsService(pool, cfg, schema, queues)
const billing = new BillingService(pool, cfg, schema, queues, refunds, overage)

/** Enough of Stripe to hold invoices and their lines, idempotency included. */
const invoices = new Map<string, any>(), items = new Map<string, any>(), subscriptions = new Map<string, any>(), keys = new Map<string, any>()
let failNextItem = false
const once = <T>(key: string, make: () => T): T => { if (!keys.has(key)) keys.set(key, make()); return keys.get(key) }
const fake = {
  accounts: { retrieve: async () => ({ id: 'acct_usage', charges_enabled: true }) },
  subscriptions: {
    list: async ({ customer }: any) => ({ data: [...subscriptions.values()].filter((s) => s.customer === customer), has_more: false }),
    retrieve: async (id: WorkspaceId) => subscriptions.get(id),
  },
  invoices: {
    list: async ({ subscription }: any) => ({ data: [...invoices.values()].filter((i) => i.subscription === subscription && i.status === 'paid').slice(-1), has_more: false }),
    listLineItems: async (id: WorkspaceId) => ({ data: invoices.get(id).lines, has_more: false }),
    retrieve: async (id: WorkspaceId) => ({ ...invoices.get(id) }),
    create: async (params: any, { idempotencyKey }: any) => once(idempotencyKey, () => {
      const invoice = { id: `in_${randomUUID()}`, status: 'draft', billing_reason: 'manual', attempted: false, ...params }
      invoices.set(invoice.id, invoice)
      return invoice
    }),
  },
  invoiceItems: {
    list: async ({ invoice }: any) => ({ data: [...items.values()].filter((i) => i.invoice === invoice), has_more: false }),
    create: async (params: any, { idempotencyKey }: any) => {
      if (invoices.get(params.invoice).status !== 'draft') throw new Error('invoice is not editable')
      const item = once(idempotencyKey, () => { const i = { id: `ii_${randomUUID()}`, ...params }; items.set(i.id, i); return i })
      if (failNextItem) { failNextItem = false; throw new Error('connection reset') }
      return item
    },
  },
  checkout: { sessions: { list: async () => ({ data: [], has_more: false }) } },
}
for (const s of [overage, refunds, billing]) Object.assign(s, { client: fake })

beforeAll(async () => { await schema.ready() }, 30_000)
afterAll(async () => { await pool.end() })

const DAY = 86_400_000
const at = (ms: number) => new Date(Date.now() + ms).toISOString()
/** A Pro subscriber in the middle of a month. */
async function subscriber(o: { limit?: number | null; interval?: 'month' | 'year'; status?: string } = {}) {
  const id = `usage-${randomUUID()}`, sub = `sub_${id}`
  subscriptions.set(sub, { id: sub, customer: `cus_${id}`, status: o.status ?? 'active', default_payment_method: `pm_${id}`, items: { data: [] } })
  return addPerson(pool, id, {
    plan: 'pro', stripe_customer_id: `cus_${id}`, stripe_account_id: 'acct_usage', stripe_mode: 'test', stripe_subscription_id: sub,
    stripe_status: o.status ?? 'active', stripe_interval: o.interval ?? 'month', stripe_paid_start: at(-10 * DAY),
    stripe_paid_until: at((o.interval === 'year' ? 355 : 20) * DAY), spend_limit: o.limit === undefined ? OVERAGE_DEFAULT_LIMIT : o.limit,
  })
}
const spend = (userId: WorkspaceId, n: number, kind: 'message' | 'data_api' = 'message') =>
  credits.charge(userId, { kind, credits: n, idempotencyKey: randomUUID() })
const bill = async (userId: WorkspaceId) => (await pool.query('SELECT * FROM lb_overage WHERE workspace_id=$1 ORDER BY period_start', [userId])).rows
/** The month ended `ago`. */
const close = (userId: WorkspaceId, ago: number) => pool.query('UPDATE lb_overage SET period_end=$2 WHERE workspace_id=$1', [userId, at(-ago)])
const linesFor = (userId: WorkspaceId) => [...items.values()].filter((i) => i.metadata.workspaceId === userId)
const event = (type: string, object: any) => ({ id: `evt_${randomUUID()}`, type, livemode: false, data: { object } }) as Stripe.Event
const INCLUDED = PLANS.pro.credits

describe('what goes on the bill', () => {
  test('the allowance first, then the wallet, then the bill', async () => {
    const u = await subscriber()
    await credits.grant(u, 100)
    await spend(u, INCLUDED)
    expect(await bill(u)).toEqual([])
    await spend(u, 150)
    expect((await bill(u)).map((r) => r.credits)).toEqual([50])
    const b = await credits.balanceOf(u)
    expect(b).toMatchObject({ left: 0, bonus: 0, overage: { available: true, used: 50, limit: 2000, left: 1950, appsLeft: 1950 + OVERAGE_APP_RESERVE } })
    const row = (await pool.query('SELECT wallet_debit, overage_credits FROM lb_credits WHERE workspace_id=$1 ORDER BY id DESC LIMIT 1', [u])).rows[0]
    expect(row).toEqual({ wallet_debit: 100, overage_credits: 50 })
  })

  test('building stops at the limit, and the end of a running request past it is not billed', async () => {
    const u = await subscriber({ limit: 1000 })
    await spend(u, INCLUDED + 990)
    await expect(credits.assert(u, 'message')).resolves.toBeDefined()
    await spend(u, 60)
    expect((await bill(u))[0].credits).toBe(1000)
    await expect(credits.assert(u, 'message')).rejects.toThrow('Credits used up')
  })

  test('apps may use the reserve past the limit, and never more', async () => {
    const u = await subscriber({ limit: 1000 })
    await spend(u, INCLUDED + 1000)
    await spend(u, 300, 'data_api')
    expect((await bill(u))[0].credits).toBe(1300)
    await spend(u, 900, 'data_api')
    expect((await bill(u))[0].credits).toBe(1000 + OVERAGE_APP_RESERVE)
    expect((await credits.balanceOf(u)).overage.appsLeft).toBe(0)
  })

  test('nothing is billed to an account that did not agree, is off, unpaid, free or made by an admin', async () => {
    const never = await subscriber({ limit: null }), off = await subscriber({ limit: 0 }), late = await subscriber({ status: 'past_due' })
    const admin = await addPerson(pool, `usage-${randomUUID()}`, { plan: 'pro', spend_limit: 2000 })
    for (const u of [never, off, late, admin]) {
      await spend(u, INCLUDED + 500)
      expect(await bill(u)).toEqual([])
      await expect(credits.assert(u, 'message')).rejects.toThrow('Credits used up')
    }
  })

  test('the limit is one of those offered, and needs a subscription', async () => {
    const u = await subscriber({ limit: null })
    await overage.setLimit(u, 1000)
    expect((await credits.balanceOf(u)).overage.limit).toBe(1000)
    await expect(overage.setLimit(u, 1_000_000)).rejects.toThrow('offered')
    const free = await addPerson(pool, `usage-${randomUUID()}`)
    await expect(overage.setLimit(free, 1000)).rejects.toThrow('active Pro')
  })

  test('each threshold notifies once a month', async () => {
    const u = await subscriber({ limit: 1000 })
    for (const n of [INCLUDED * 0.5, INCLUDED * 0.35, INCLUDED * 0.15, 700, 100, 50, 150, 10]) await spend(u, n)
    await overage.run(); await overage.run()
    expect(pushed.filter((p) => p.userId === u).map((p) => p.title).sort()).toEqual([
      'Close to your spending limit', 'Most of this month’s included usage is spent', 'Spending limit reached', 'This month’s included $6 is used up'])
  })
})

describe('collecting a closed month', () => {
  const renewal = (u: string) => {
    const invoice = { id: `in_${randomUUID()}`, customer: `cus_${u}`, status: 'draft', billing_reason: 'subscription_cycle', attempted: false, lines: [] }
    invoices.set(invoice.id, invoice)
    return invoice
  }

  test('the renewal draft gets one line, however often the webhook arrives, and payment settles it', async () => {
    const u = await subscriber()
    await spend(u, INCLUDED + 345)
    const invoice = renewal(u)
    await overage.onInvoice(u, 'invoice.created', invoice.id)
    expect(linesFor(u)).toEqual([]) // the month is still open
    await close(u, 1000)
    await billing.apply(event('invoice.created', invoice))
    await billing.apply(event('invoice.created', invoice))
    expect(linesFor(u)).toMatchObject([{ invoice: invoice.id, amount: 345, currency: 'usd' }])
    expect((await bill(u))[0].status).toBe('invoiced')
    invoice.status = 'paid'
    await billing.apply(event('invoice.paid', invoice))
    expect((await bill(u))[0].status).toBe('paid')
  })

  test('a line made just before a crash is found again, not made twice', async () => {
    const u = await subscriber()
    await spend(u, INCLUDED + 700)
    await close(u, 1000)
    const invoice = renewal(u)
    failNextItem = true
    await expect(overage.onInvoice(u, 'invoice.created', invoice.id)).rejects.toThrow('connection reset')
    keys.clear() // idempotency keys do not live forever
    invoice.status = 'open'
    await pool.query('UPDATE lb_overage SET updated_at=$2 WHERE workspace_id=$1', [u, at(-10 * 60_000)])
    await overage.run()
    expect(linesFor(u)).toHaveLength(1)
    expect((await bill(u))[0]).toMatchObject({ status: 'invoiced', stripe_invoice_id: invoice.id })
  })

  test('an invoice finalized without the line gives the month back to the next one', async () => {
    const u = await subscriber({ interval: 'year' })
    await spend(u, INCLUDED + 700)
    await close(u, 3 * 3600_000)
    const invoice = renewal(u)
    await pool.query(`UPDATE lb_overage SET status='billing', stripe_invoice_id=$2, updated_at=$3 WHERE workspace_id=$1`, [u, invoice.id, at(-10 * 60_000)])
    invoice.status = 'open'
    await overage.run()
    expect(linesFor(u)).toMatchObject([{ amount: 700 }])
    expect((await bill(u))[0].stripe_invoice_id).not.toBe(invoice.id)
  })

  test('a yearly plan gets an invoice of its own, on the card of the subscription, once it is worth one', async () => {
    const small = await subscriber({ interval: 'year' }), large = await subscriber({ interval: 'year' })
    await spend(small, INCLUDED + 120); await spend(large, INCLUDED + 800)
    for (const u of [small, large]) await close(u, 3 * 3600_000)
    await overage.run(); await overage.run()
    expect(linesFor(small)).toEqual([])
    expect((await bill(small))[0].status).toBe('open')
    expect(linesFor(large)).toMatchObject([{ amount: 800 }])
    expect(invoices.get(linesFor(large)[0].invoice)).toMatchObject({ customer: `cus_${large}`, default_payment_method: `pm_${large}`, auto_advance: true, pending_invoice_items_behavior: 'exclude' })
  })

  test('a monthly renewal is waited for, then billed without it', async () => {
    const u = await subscriber()
    await spend(u, INCLUDED + 800)
    await close(u, 24 * 3600_000)
    await overage.run()
    expect(linesFor(u)).toEqual([])
    await close(u, 73 * 3600_000)
    await overage.run()
    expect(linesFor(u)).toHaveLength(1)
  })

  test('an ended subscription is billed for its last month, and cents are let go', async () => {
    const owes = await subscriber(), cents = await subscriber()
    await spend(owes, INCLUDED + 90); await spend(cents, INCLUDED + 20)
    for (const u of [owes, cents]) {
      await close(u, 3 * 3600_000)
      await pool.query(`UPDATE lb_workspaces SET stripe_status='canceled' WHERE id=$1`, [u])
    }
    await overage.run()
    expect(linesFor(owes)).toMatchObject([{ amount: 90 }])
    expect(linesFor(cents)).toEqual([])
    expect((await bill(cents))[0].status).toBe('waived')
  })

  test('a failed payment stops further usage past the plan until it is paid', async () => {
    const u = await subscriber({ interval: 'year' })
    await spend(u, INCLUDED + 800)
    await close(u, 3 * 3600_000)
    await overage.run()
    const invoice = invoices.get(linesFor(u)[0].invoice)
    Object.assign(invoice, { status: 'open', attempted: true })
    await billing.apply(event('invoice.payment_failed', invoice))
    expect((await credits.balanceOf(u)).overage).toMatchObject({ unpaid: true, left: 0, appsLeft: 0 })
    await expect(credits.assert(u, 'message')).rejects.toThrow('Credits used up')
    invoice.status = 'paid'
    // The webhook was lost; the tick asks.
    await pool.query('UPDATE lb_overage SET updated_at=$2 WHERE workspace_id=$1', [u, at(-7 * 3600_000)])
    await overage.run()
    expect((await credits.balanceOf(u)).overage.unpaid).toBe(false)
  })
})

test('a subscription starts with a limit only when its checkout stated the terms', async () => {
  for (const [metadata, expected] of [[{ usage: '1' }, OVERAGE_DEFAULT_LIMIT], [{}, null]] as const) {
    const id = personalWorkspace(`usage-${randomUUID()}`), sub = `sub_${id}`, start = Math.floor(Date.now() / 1000) - 60
    await addPerson(pool, id, { stripe_customer_id: `cus_${id}`, stripe_account_id: 'acct_usage', stripe_mode: 'test' })
    subscriptions.set(sub, { id: sub, customer: `cus_${id}`, created: start, status: 'active', cancel_at_period_end: false, metadata, items: { data: [{ price: { id: 'price_month', recurring: { interval: 'month' } } }] } })
    const invoice = { id: `in_${id}`, customer: `cus_${id}`, subscription: sub, status: 'paid', lines: [{ pricing: { price_details: { price: 'price_month' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } }, period: { start, end: start + 30 * 86400 } }] }
    invoices.set(invoice.id, invoice)
    await billing.apply(event('invoice.paid', invoice))
    const limit = async () => (await pool.query('SELECT spend_limit FROM lb_workspaces WHERE id=$1', [id])).rows[0].spend_limit
    expect(await limit()).toBe(expected)
    await overage.setLimit(id, 0)
    await billing.apply(event('customer.subscription.updated', { id: sub, customer: `cus_${id}` }))
    expect(await limit()).toBe(0)
  }
})

describe('limits above the first one', () => {
  const max = async (id: WorkspaceId) => (await credits.balanceOf(id)).overage.maxLimit

  test('open after a paid renewal, not after the first payment or a renewal that cost nothing', async () => {
    const u = await subscriber(), sub = `sub_${u}`, start = Math.floor(Date.now() / 1000) - 60
    Object.assign(subscriptions.get(sub), { created: start, cancel_at_period_end: false, metadata: { usage: '1' }, items: { data: [{ price: { id: 'price_month', recurring: { interval: 'month' } } }] } })
    const pay = async (billing_reason: string, amount_paid: number) => {
      const invoice = { id: `in_${randomUUID()}`, customer: `cus_${u}`, subscription: sub, status: 'paid', billing_reason, amount_paid, lines: [{ pricing: { price_details: { price: 'price_month' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } }, period: { start, end: start + 30 * 86400 } }] }
      invoices.set(invoice.id, invoice)
      await billing.apply(event('invoice.paid', invoice))
    }
    await pay('subscription_create', 900)
    await pay('subscription_cycle', 0)
    expect(await max(u)).toBe(OVERAGE_FIRST_LIMIT)
    await expect(overage.setLimit(u, 5000)).rejects.toThrow('Limits above $20')
    await overage.setLimit(u, 1000)
    await pay('subscription_cycle', 900)
    await overage.setLimit(u, 10_000)
    // Stays open when a later invoice is of another kind.
    await pay('subscription_update', 100)
    expect((await credits.balanceOf(u)).overage).toMatchObject({ limit: 10_000, maxLimit: 10_000 })
  })

  test('open on a yearly plan once an invoice for usage is paid', async () => {
    const u = await subscriber({ interval: 'year' })
    await spend(u, INCLUDED + 800)
    await close(u, 3 * 3600_000)
    await overage.run()
    expect(await max(u)).toBe(OVERAGE_FIRST_LIMIT)
    const invoice = invoices.get(linesFor(u)[0].invoice)
    invoice.status = 'paid'
    await billing.apply(event('invoice.paid', invoice))
    await expect(overage.setLimit(u, 5000)).resolves.toBeUndefined()
  })
})

describe('storage past the plan', () => {
  const storage = new StorageUsageService(pool, schema, limits, credits)
  const store = (userId: WorkspaceId, gb: number) => pool.query(
    `INSERT INTO lb_storage_files(key,workspace_id,category,bytes) VALUES($1,$2,'database',$3)`, [randomUUID(), userId, (PLANS.pro.storageMb / 1024 + gb) * 1024 ** 3])
  const charged = async (id: WorkspaceId) => Number((await pool.query(`SELECT coalesce(sum(credits),0) n FROM lb_credits WHERE workspace_id=$1 AND kind='storage'`, [id])).rows[0].n)
  const day = (n: number) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), n, 12)) }

  test('with the allowance gone, new data is taken only from an account that pays for usage', async () => {
    const payer = await subscriber(), off = await subscriber({ limit: 0 })
    for (const u of [payer, off]) { await store(u, 1); await spend(u, INCLUDED) }
    await expect(limits.assertAccount(payer)).resolves.toBeUndefined()
    await expect(limits.assertAccount(off)).rejects.toBeInstanceOf(QuotaExceeded)
  })

  test('nobody can store more than a month of their limit would pay for', async () => {
    const u = await subscriber({ limit: 1000 }) // $6 + $10 + $5 a month is 87.5 GB at $0.24
    await store(u, 87)
    await expect(limits.assertAccount(u)).resolves.toBeUndefined()
    await store(u, 1)
    await expect(limits.assertAccount(u)).rejects.toBeInstanceOf(QuotaExceeded)
  })

  test('goes on the bill once the allowance is gone, and days before the owner agreed never do', async () => {
    const u = await subscriber({ limit: 0 })
    await store(u, 100) // 80 credits a day
    await spend(u, INCLUDED)
    await storage.measure(day(1)); await storage.measure(day(2))
    expect(await bill(u)).toEqual([])
    await overage.setLimit(u, 2000)
    await storage.measure(day(3)); await storage.measure(day(3))
    expect(await charged(u)).toBe(80)
    expect((await bill(u))[0].credits).toBe(80)
  })
})
