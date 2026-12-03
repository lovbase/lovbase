import { Hono } from 'hono'
import type { Container } from '../../di'
import type { HttpEnv } from '../../http/kit'
import { ConfigService } from '../../config/config.service'
import { BillingService } from './billing.service'

/** Stripe subscriptions and credit packs. Unsigned requests are rejected; the raw body is what is signed. */
export function billingRoutes(c: Container) {
  const billing = c.get(BillingService), cfg = c.get(ConfigService)
  return new Hono<HttpEnv>().post('/webhook', async (ctx) => {
    if (!cfg.env.STRIPE_WEBHOOK_SECRET || !billing.enabled) return ctx.text('billing disabled', 501)
    const payload = Buffer.from(await ctx.req.arrayBuffer())
    let event
    try { event = await billing.parseWebhook(payload, ctx.req.header('stripe-signature')) }
    catch { return ctx.text('bad signature', 400) }
    return ctx.json({ handled: await billing.apply(event) })
  })
}
