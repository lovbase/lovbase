import { CREDIT_PACKS, PLANS } from '@lovbase/core/plans'

// Keep the endpoint snapshot shape aligned with the installed SDK, including local forwarding.
export const STRIPE_API_VERSION = '2026-09-30.endive' as const
export const STRIPE_EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed', 'checkout.session.expired',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  // `created` is when usage past the plan joins a renewal; `voided` is when some of it is forgiven.
  'invoice.created', 'invoice.paid', 'invoice.payment_failed', 'invoice.voided',
  'charge.refunded', 'refund.created', 'refund.updated',
  'charge.dispute.created', 'charge.dispute.closed',
] as const
/**
 * Stripe prices are immutable, so every change to an amount in plans.ts needs a new generation of
 * lookup keys: bump this with it. The setup scripts then create new prices beside the old ones,
 * which existing subscribers keep (see STRIPE_PRICE_PRO_LEGACY).
 *
 * v1: Pro $25/$240, packs 200/$10, 1,000/$45, 5,000/$200. v2: Pro $9/$96, a cent a credit.
 */
export const STRIPE_CATALOG_VERSION = 'v2'

type CatalogItem = {
  key: string; name: string; amount: number; interval?: 'month' | 'year'; env: string
  /** Lookup key of the price. */
  lookup: string
  /** The product the price belongs to. Pro is one product for good; a pack's name states its size, so it is new each generation. */
  product: { id: string; key: string }
}
const PRO = { id: 'lovbase_pro_v1', key: 'pro' }
const lookupOf = (key: string) => `lovbase_${key}_${STRIPE_CATALOG_VERSION}`
export const stripeCatalog: CatalogItem[] = [
  { key: 'pro_monthly', name: 'Lovbase Pro', amount: PLANS.pro.price * 100, interval: 'month', env: 'STRIPE_PRICE_PRO_MONTHLY', lookup: lookupOf('pro_monthly'), product: PRO },
  { key: 'pro_yearly', name: 'Lovbase Pro', amount: PLANS.pro.yearlyPrice * 1200, interval: 'year', env: 'STRIPE_PRICE_PRO_YEARLY', lookup: lookupOf('pro_yearly'), product: PRO },
  ...CREDIT_PACKS.map((p): CatalogItem => {
    const key = `credits_${p.id}`
    return { key, name: `Lovbase ${p.credits} credits`, amount: p.price * 100, env: `STRIPE_PRICE_CREDITS_${p.id.toUpperCase()}`, lookup: lookupOf(key), product: { id: lookupOf(key), key: `${key}_${STRIPE_CATALOG_VERSION}` } }
  }),
]
export function priceMatches(price: { active: boolean; livemode: boolean; currency: string; unit_amount: number | null; tax_behavior?: string | null; recurring?: { interval: string; interval_count: number } | null }, live: boolean, amount: number, interval?: string) {
  return price.active && price.livemode === live && price.currency === 'usd' && price.unit_amount === amount && price.tax_behavior !== 'inclusive'
    && (interval ? price.recurring?.interval === interval && price.recurring.interval_count === 1 : !price.recurring)
}
