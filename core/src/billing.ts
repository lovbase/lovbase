import { CREDIT_PACKS, FREE_WELCOME_CREDITS, PLANS, type CreditPack, type DataApiAllowance, type Plan, type PlanSpec } from './plans'

/** Stripe-backed plans expire locally even when a cancellation webhook is delayed. */
export function effectivePlan(row: { plan: Plan; stripe_subscription_id?: string | null; stripe_paid_until?: string | Date | null; stripe_paid_start?: string | Date | null }, now = new Date()): Plan {
  // Business is granted manually; Stripe only sells Pro. Old Pro billing cannot expire it.
  if (row.plan === 'business') return 'business'
  if (row.stripe_subscription_id && (!row.stripe_paid_until || new Date(row.stripe_paid_until) <= now || !!row.stripe_paid_start && new Date(row.stripe_paid_start) > now)) return 'free'
  return row.plan
}

/** Compute each month from the original anchor: Jan 31 → Feb 28 → Mar 31, without drift. */
export function creditPeriod(anchor: string | Date | null, now = new Date()): { start: Date; end: Date } {
  if (!anchor) {
    return { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) }
  }
  const base = new Date(anchor)
  if (!Number.isFinite(base.getTime())) return creditPeriod(null, now)
  const at = (offset: number) => {
    const d = new Date(base)
    d.setUTCDate(1)
    d.setUTCMonth(base.getUTCMonth() + offset)
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    d.setUTCDate(Math.min(base.getUTCDate(), last))
    return d
  }
  let offset = Math.max(0, (now.getUTCFullYear() - base.getUTCFullYear()) * 12 + now.getUTCMonth() - base.getUTCMonth())
  if (at(offset) > now && offset > 0) offset--
  return { start: at(offset), end: at(offset + 1) }
}

// ── What a credit is ──
//
// A credit used to mean "one conversation", which is not a unit of anything: one turn can be a
// five-token question or ten tool steps over a 40k-character file. Selling those at the same price
// is how you lose money without being able to see it happening.
//
// A credit is now a fixed amount of *real spend*. Everything below exists to turn measured usage —
// tokens at a model's price, seconds of container time — into that unit, and to make the plan
// allowances checkable against revenue instead of chosen by feel.

/**
 * What a credit is worth to the person spending it: one cent of usage. Packs sell credits at exactly
 * this price, so "how much did that cost" never needs a conversion table. Changing it re-prices
 * every plan; see `planMargin`.
 */
export const CREDIT_USD = 0.01

/**
 * The one markup, on everything metered. Card fees, retries and the usage no provider reports come
 * out of it. Internal: the product shows prices, not how they are made up, so keep this number and
 * the reasoning behind it out of user-facing copy.
 */
export const SERVICE_MARGIN = 1.2

/** What a credit costs the platform once spent. The rest of `CREDIT_USD` is the markup. */
export const CREDIT_COST_USD = CREDIT_USD / SERVICE_MARGIN

export type Tier = 'fast' | 'standard' | 'advanced'

export const TIERS: Tier[] = ['fast', 'standard', 'advanced']

/**
 * The tier a request actually runs on: the one asked for, or the plan's best below it when the
 * plan stops short, among the tiers the platform has configured. When nothing at or below the
 * plan's ceiling is configured, the cheapest configured tier: a free account that can run nothing
 * has no experience at all, and credits and the free budget still bound what it spends. Null only
 * when no tier is configured.
 */
export function tierFor(requested: Tier | undefined, maxTier: Tier, offered: readonly Tier[], fallback: Tier): Tier | null {
  const cap = TIERS.indexOf(maxTier)
  const allowed = (t: Tier) => TIERS.indexOf(t) <= cap && offered.includes(t)
  const wanted = requested && offered.includes(requested) ? requested : fallback
  if (allowed(wanted)) return wanted
  // Below what was wanted, the nearest first: someone who asked for advanced gets standard.
  for (let i = Math.min(cap, TIERS.indexOf(wanted)); i >= 0; i--) if (allowed(TIERS[i])) return TIERS[i]
  return TIERS.find((t) => offered.includes(t)) ?? null
}

export const TIER_LABEL: Record<Tier, { zh: string; en: string }> = {
  fast: { zh: '快速', en: 'Fast' },
  standard: { zh: '标准', en: 'Standard' },
  advanced: { zh: '高级', en: 'Advanced' },
}

/**
 * Markup on measured cost, per tier. The same everywhere: a better model costs more because its
 * provider charges more, never because we take a bigger cut of it. Kept per tier because an admin
 * can still override one at runtime (Admin → Billing).
 */
export const TIER_MARGIN: Record<Tier, number> = {
  fast: SERVICE_MARGIN,
  standard: SERVICE_MARGIN,
  advanced: SERVICE_MARGIN,
}

/** List price of a model, per million tokens, before the tier markup. */
export type ModelRate = {
  tier: Tier; inPer1M: number; outPer1M: number; cachedInPer1M?: number
  /** Above this input length the provider reprices the entire request, including cached input. */
  longContext?: { aboveTokens: number; inputMultiplier: number; outputMultiplier: number }
}

/**
 * Starting point only — an admin edits this table at runtime (Admin → Billing), because provider
 * prices move and which model sits in which tier is a business call, not a constant.
 *
 * GPT rates are OpenAI Standard API prices, verified 2026-10-30:
 * https://developers.openai.com/api/docs/pricing
 * Gateways with different prices must override these in billing.rates. Cache discounts apply only
 * to provider-reported cache hits; a model without a configured rate keeps the fallback below.
 */
export const DEFAULT_MODEL_RATES: Record<string, ModelRate> = {
  'gpt-6-luna': {
    tier: 'fast', inPer1M: 0.1, outPer1M: 0.5, cachedInPer1M: 0.01,
    longContext: { aboveTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.1-sol': {
    tier: 'standard', inPer1M: 2, outPer1M: 10, cachedInPer1M: 0.1,
    longContext: { aboveTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6-astra': {
    tier: 'advanced', inPer1M: 10, outPer1M: 50, cachedInPer1M: 1,
    longContext: { aboveTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-5.6-sol': { tier: 'standard', inPer1M: 3, outPer1M: 15 },
  'claude-sonnet-5': { tier: 'standard', inPer1M: 3, outPer1M: 15 },
  'claude-opus-5': { tier: 'advanced', inPer1M: 15, outPer1M: 75 },
  'claude-haiku-4-5-20251001': { tier: 'fast', inPer1M: 1, outPer1M: 5 },
}

/**
 * A model nobody configured. Priced as the most expensive tier on purpose: an unknown model is a
 * model whose bill you have not seen, and guessing cheap is how the gap opens up silently.
 */
export const FALLBACK_RATE: ModelRate = { tier: 'advanced', inPer1M: 15, outPer1M: 75 }

export const rateFor = (model: string, table: Record<string, ModelRate> = DEFAULT_MODEL_RATES): ModelRate =>
  table[model] ?? FALLBACK_RATE

// ── Everything that is not tokens ──
//
// Every number in this block is a placeholder to be replaced from an actual invoice. They are set
// pessimistically, because the failure mode of guessing low is a bill you only notice at the end
// of the month. What matters here is that each cost driver has a line rather than being forgotten.

/**
 * Sandbox containers, per wall-clock minute of a `standard-2` instance (1 vCPU, 6 GiB, 12 GB disk),
 * the type sandbox/wrangler.jsonc runs. Keep the two in step: a bigger instance billed at a smaller
 * one's rate undercharges every second of every build.
 *
 * Memory and disk are billed on *provisioned* resources for as long as the instance exists;
 * CPU is billed on *active* time only. So an idle container costs
 * 6 GiB × $0.0000025 + 12 GB × $0.00000007 ≈ $0.00095 a minute, and a busy one adds at most
 * 1 × $0.00002 × 60 = $0.0012 more. This constant assumes the CPU is busy the whole time.
 * Rates: https://developers.cloudflare.com/containers/pricing/ (checked 2026-12-06).
 *
 * Active-CPU billing is the reason this workload is cheap: an agent sandbox is busy for minutes
 * and idle for hours, and the idle hours cost almost nothing.
 */
export const CONTAINER_USD_PER_MIN = 0.0022

/**
 * A preview keeps a container alive for the idle window even after the tab is closed, so opening
 * one costs that whole window whether or not anybody watches. Keep in step with SANDBOX_SLEEP_AFTER.
 */
export const PREVIEW_WINDOW_MIN = 5

/**
 * Database storage (each project's SQLite, a Durable Object), per GB per month. A standing cost:
 * the tenant pays it while idle. Applied to the whole storage allowance, files included, although
 * files sit in R2 at a fraction of this — the allowance does not say which kind a tenant fills.
 * https://developers.cloudflare.com/durable-objects/platform/pricing/ (checked 2026-12-06).
 */
export const DB_STORAGE_USD_PER_GB_MONTH = 0.2

/** Object storage holding published apps. Small per app, but it never stops. */
export const PUBLISHED_STORAGE_USD_PER_GB_MONTH = 0.015

/** Typical built size of one published app. */
export const PUBLISHED_APP_GB = 0.01

// Egress is not a line here, on purpose: published apps are served from R2 and Workers, neither of
// which charges for bandwidth. That is load-bearing — at $0.09/GB a busy Business tenant would cost
// more than the plan earns — so moving the published copy anywhere that bills egress is a pricing
// decision, and the plan table has to be recomputed the day it happens.

/**
 * One call to the data API, wherever it comes from. Each is a request to the `lovbase` Worker
 * ($0.30/M) plus its CPU (~5 ms at $0.02/M ms), a request to the platform database to resolve the
 * token ($0.15/M) and one to the project's own database ($0.15/M), and a few milliseconds of their
 * duration. Rounded up. Workers and Durable Objects pricing, checked 2026-12-06:
 * https://developers.cloudflare.com/workers/platform/pricing/
 * https://developers.cloudflare.com/durable-objects/platform/pricing/
 */
export const DATA_REQUEST_USD_PER_M = 0.75

/** SQLite rows read in a project's Durable Object. Cheap, but a query without an index reads every row. */
export const ROWS_READ_USD_PER_M = 0.001

/** SQLite rows written in a project's Durable Object, index entries included. The expensive half. */
export const ROWS_WRITTEN_USD_PER_M = 1

/** What a month of the data API costs at most, spent to the allowance. */
export const dataApiCostUsd = (a: DataApiAllowance) =>
  (a.requests * DATA_REQUEST_USD_PER_M + a.rowsRead * ROWS_READ_USD_PER_M + a.rowsWritten * ROWS_WRITTEN_USD_PER_M) / 1_000_000

export type DataApiUsage = DataApiAllowance

/**
 * Credits owed for database work past the monthly allowance, at cost plus the one markup. Each unit
 * is billed only for its own excess: unused requests do not pay for extra rows. Rounded up over the
 * month, not per call, so a caller bills the difference against what it has already charged.
 */
export function dataApiOverageCredits(used: DataApiUsage, allowed: DataApiAllowance): number {
  const over = (k: keyof DataApiAllowance) => Math.max(0, used[k] - allowed[k])
  const cost = dataApiCostUsd({ requests: over('requests'), rowsRead: over('rowsRead'), rowsWritten: over('rowsWritten') })
  // The epsilon keeps floating point from rounding to one credit more than it is.
  return Math.max(0, Math.ceil((cost * SERVICE_MARGIN) / CREDIT_USD - 1e-9))
}

/** A month of storage is billed as thirty days, whatever the month, so a day costs the same all year. */
export const STORAGE_MONTH_DAYS = 30

/**
 * Credits owed for storage past the plan's included amount: `mbDays` is the excess in MB, summed
 * over the days it was kept. Rounded up over the month, like the data API.
 */
export function storageOverageCredits(mbDays: number): number {
  const cost = (Math.max(0, mbDays) / 1024 / STORAGE_MONTH_DAYS) * DB_STORAGE_USD_PER_GB_MONTH
  return Math.max(0, Math.ceil((cost * SERVICE_MARGIN) / CREDIT_USD - 1e-9))
}

/**
 * What use past the included amounts costs, in USD, as the pricing page states it. Derived from
 * the numbers that do the charging, so the page cannot promise a different price.
 */
export const USAGE_PRICES = {
  storageGbMonth: DB_STORAGE_USD_PER_GB_MONTH * SERVICE_MARGIN,
  requestsPerM: DATA_REQUEST_USD_PER_M * SERVICE_MARGIN,
  rowsWrittenPerM: ROWS_WRITTEN_USD_PER_M * SERVICE_MARGIN,
  rowsReadPerB: ROWS_READ_USD_PER_M * 1000 * SERVICE_MARGIN,
} as const

/** Credits as the money they are: 600 is "$6", 7 is "$0.07". */
export function usd(credits: number): string {
  const amount = Math.abs(credits) * CREDIT_USD
  const digits = credits % 100 === 0 ? 0 : 2
  return `${credits < 0 ? '-' : ''}$${amount.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

/** Which part of the allowance is used up, or null while there is room in all three. */
export function dataApiExceeded(used: DataApiUsage, allowed: DataApiAllowance): keyof DataApiAllowance | null {
  for (const k of ['requests', 'rowsRead', 'rowsWritten'] as const) if (used[k] >= allowed[k]) return k
  return null
}

/** A calendar month in UTC, as `YYYY-MM`: the period of the data API allowance and the free budget. */
export const utcMonth = (now = new Date()) => now.toISOString().slice(0, 7)

/** The calendar month (UTC) the data API allowance is counted in. */
export const dataApiPeriod = utcMonth

export type Usage = { inTokens: number; outTokens: number; cachedTokens?: number }

/** Raw provider cost of one exchange, before any markup. */
export const tokenCostUsd = (u: Usage, rate: ModelRate) => {
  const cached = Math.min(u.inTokens, u.cachedTokens ?? 0)
  const long = rate.longContext && u.inTokens > rate.longContext.aboveTokens ? rate.longContext : undefined
  const input = (u.inTokens - cached) * rate.inPer1M + cached * (rate.cachedInPer1M ?? rate.inPer1M)
  return (input * (long?.inputMultiplier ?? 1) + u.outTokens * rate.outPer1M * (long?.outputMultiplier ?? 1)) / 1_000_000
}

export const containerCostUsd = (seconds: number) => (seconds / 60) * CONTAINER_USD_PER_MIN

/** One preview open, priced as the full idle window because that is what it reserves. */
export const previewCostUsd = () => PREVIEW_WINDOW_MIN * CONTAINER_USD_PER_MIN

/** Never free: a turn that somehow measured zero still consumed a slot and a request. */
const atLeastOne = (n: number) => Math.max(1, Math.ceil(n))

/**
 * Credits for model usage. `byok` zeroes it — the user paid the provider directly, so charging
 * them again for it is charging twice for one thing, and it punishes the only behaviour that
 * lowers the platform's bill.
 */
export function creditsForTokens(
  u: Usage,
  rate: ModelRate,
  opts: { byok?: boolean; margin?: number } = {},
): number {
  if (opts.byok) return 0
  return atLeastOne(rawCreditsForTokens(u, rate, opts))
}

/** Model usage in credits before rounding, markup included. What `runCredits` accumulates. */
export function rawCreditsForTokens(u: Usage, rate: ModelRate, opts: { byok?: boolean; margin?: number } = {}): number {
  if (opts.byok) return 0
  return (tokenCostUsd(u, rate) * (opts.margin ?? TIER_MARGIN[rate.tier])) / CREDIT_USD
}

/**
 * What one request adds to its run's charge, when the run is rounded up once rather than each
 * request on its own.
 *
 * A turn is tens of requests. Rounding each up to a whole credit charged a cheap model for the
 * rounding rather than the tokens: twenty requests worth 0.1 credit each came to 20 credits, not
 * 2. Instead the run's running total is rounded up, and each request pays the step it moves that
 * total by. Nothing is lost to the platform: the run still costs at least one credit, every
 * credit still covers its cost and markup, and the charges sum to exactly ceil(total).
 */
export function runCredits(previousRaw: number, previousCharged: number, raw: number): number {
  // The epsilon keeps 0.1 + 0.2 from rounding to one credit more than it is.
  return Math.max(0, Math.ceil(previousRaw + raw - 1e-9) - previousCharged)
}

/** Credits for container time. Charged to BYOK users too: that hardware is still ours. */
export function creditsForContainer(seconds: number, tier: Tier = 'standard', margin?: number): number {
  return atLeastOne((containerCostUsd(seconds) * (margin ?? TIER_MARGIN[tier])) / CREDIT_USD)
}

/** Credits for opening a preview on a cold container. A warm reopen reserves nothing new and is free. */
export function creditsForPreview(tier: Tier = 'standard', margin?: number): number {
  return atLeastOne((previewCostUsd() * (margin ?? TIER_MARGIN[tier])) / CREDIT_USD)
}

// ── The guarantee ──
//
// The point of denominating credits in money is that "will this plan lose money" stops being a
// feeling. A plan's whole allowance, spent at the worst rate, is its cost ceiling; compare that
// against what the plan actually earns and the answer is arithmetic.

/** Card fees come off the top before any of it is ours: a share of the payment, plus a fixed part. */
export const PAYMENT_FEE_RATE = 0.035
export const PAYMENT_FEE_FIXED_USD = 0.3

/**
 * The band a price must land in when its buyer uses everything they paid for. Below the floor we
 * lose money; above the ceiling it is no longer the cheap option for a small business, which is the
 * position. Both ends are guarded by the tests, so neither can drift unnoticed.
 */
export const MIN_MARGIN = 0.1
export const MAX_MARGIN = 0.3

/** A free user is an acquisition cost, so it is capped in absolute terms rather than as a ratio. */
export const FREE_COGS_CEILING_USD = 0.5

/** The most a free account's one-time welcome credits may cost, spent in full. */
export const FREE_WELCOME_CEILING_USD = 1

/** Why the welcome credits cost more than the ceiling allows, or null when they fit. */
export function welcomeBudgetError(credits = FREE_WELCOME_CREDITS): string | null {
  const cost = credits * CREDIT_USD
  return cost <= FREE_WELCOME_CEILING_USD
    ? null
    : `welcome: ${credits} credits cost $${cost.toFixed(2)}, over the $${FREE_WELCOME_CEILING_USD} ceiling`
}

/**
 * What a plan costs every month even if the user never sends a message: the data they are allowed
 * to store, the apps they are allowed to keep published, and the database work those apps may do.
 * An unlimited number of apps adds nothing here: their files count towards the storage allowance.
 *
 * This is the half that credits cannot cover. A credit allowance bounds what someone can *do*;
 * it says nothing about what they are allowed to *keep*, and a full 50 GB tenant costs the same
 * whether they log in or not. Anything standing therefore needs a per-plan ceiling, or the plan
 * has no worst case at all.
 */
export const planStandingUsd = (p: PlanSpec) =>
  (p.storageMb / 1024) * DB_STORAGE_USD_PER_GB_MONTH +
  (p.publishedApps ?? 0) * PUBLISHED_APP_GB * PUBLISHED_STORAGE_USD_PER_GB_MONTH +
  dataApiCostUsd(p.dataApi)

/** Worst-case monthly cost of a plan: every credit spent, on top of everything standing. */
export const planCogsUsd = (p: PlanSpec) => p.credits * CREDIT_COST_USD + planStandingUsd(p)

/** Monthly revenue after fees, at the *yearly* price unless told otherwise: the lower of the two, so the one to test against. */
export const planRevenueUsd = (p: PlanSpec, billing: 'monthly' | 'yearly' = 'yearly') => {
  const yearly = billing === 'yearly' && p.yearlyPrice > 0
  const price = yearly ? p.yearlyPrice : p.price
  return price <= 0 ? 0 : price * (1 - PAYMENT_FEE_RATE) - PAYMENT_FEE_FIXED_USD / (yearly ? 12 : 1)
}

/**
 * Gross margin on a plan whose user burns every credit they were given.
 * `null` for free plans, where there is no revenue to take a ratio of.
 */
export function planMargin(p: PlanSpec, billing: 'monthly' | 'yearly' = 'yearly'): number | null {
  const revenue = planRevenueUsd(p, billing)
  if (revenue <= 0) return null
  return (revenue - planCogsUsd(p)) / revenue
}

/** Why a plan fails its budget, or null when it clears. Used by the test that guards the plan table. */
export function planBudgetError(p: PlanSpec): string | null {
  const cogs = planCogsUsd(p)
  const revenue = planRevenueUsd(p)
  if (revenue <= 0)
    return cogs <= FREE_COGS_CEILING_USD
      ? null
      : `${p.id}: ${p.credits} credits cost $${cogs.toFixed(2)} a month, over the $${FREE_COGS_CEILING_USD} free ceiling`
  return bandError(p.id, p.credits, cogs, revenue) ?? bandError(`${p.id} (monthly)`, p.credits, cogs, planRevenueUsd(p, 'monthly'))
}

function bandError(what: string, credits: number, cogs: number, revenue: number): string | null {
  const margin = (revenue - cogs) / revenue
  if (margin >= MIN_MARGIN && margin <= MAX_MARGIN) return null
  return `${what}: ${credits} credits cost $${cogs.toFixed(2)} against $${revenue.toFixed(2)} of revenue — ` +
    `a ${(margin * 100).toFixed(1)}% margin, outside ${MIN_MARGIN * 100}–${MAX_MARGIN * 100}%`
}

/**
 * The largest credit allowance a plan could carry and still clear its budget, once its standing
 * costs are paid. Negative means the plan cannot afford what it already gives away for free.
 */
export function maxCreditsFor(p: PlanSpec): number {
  const revenue = planRevenueUsd(p)
  const budget = revenue <= 0 ? FREE_COGS_CEILING_USD : revenue * (1 - MIN_MARGIN)
  return Math.floor((budget - planStandingUsd(p)) / CREDIT_COST_USD)
}

/**
 * How much of one charge comes out of the wallet.
 *
 * The plan's allowance is spent first and the wallet covers the overflow, so the wallet pays for
 * the part of this period's spend that runs past the allowance — and never more than the charge
 * being made, or a top-up would retroactively pay for turns that happened before it was bought.
 *
 * `usedAfter` is the period's spend *including* this charge. CreditsService mirrors this
 * expression in SQL so the read and the write happen in one statement; this is its definition.
 */
export const walletSpend = (usedAfter: number, included: number, charge: number) =>
  Math.max(0, Math.min(charge, usedAfter - included))

// ── Top-ups ──
//
// A pack has no standing cost — it buys credits, not storage or published apps — so its budget is
// the same question with one term: what the credits can cost, against what the pack earns.

export const packCogsUsd = (p: CreditPack) => p.credits * CREDIT_COST_USD
export const packRevenueUsd = (p: CreditPack) => p.price * (1 - PAYMENT_FEE_RATE) - PAYMENT_FEE_FIXED_USD

/** Gross margin on a pack whose every credit is burned. */
export const packMargin = (p: CreditPack) => (packRevenueUsd(p) - packCogsUsd(p)) / packRevenueUsd(p)

/** Why a pack fails its budget, or null when it clears. Guarded by the same test as the plans. */
export const packBudgetError = (p: CreditPack): string | null =>
  bandError(`pack ${p.id}`, p.credits, packCogsUsd(p), packRevenueUsd(p))

/** The most credits a pack could carry at its price and still clear its budget. */
export const maxPackCreditsFor = (p: CreditPack) => Math.floor((packRevenueUsd(p) * (1 - MIN_MARGIN)) / CREDIT_COST_USD)

export const packReport = () =>
  CREDIT_PACKS.map((p) => ({
    pack: p.id,
    credits: p.credits,
    usdPerCredit: +(p.price / p.credits).toFixed(4),
    headroom: maxPackCreditsFor(p) - p.credits,
    cogsUsd: +packCogsUsd(p).toFixed(2),
    revenueUsd: +packRevenueUsd(p).toFixed(2),
    margin: +(packMargin(p) * 100).toFixed(1),
    error: packBudgetError(p),
  }))

export const budgetReport = () =>
  (Object.keys(PLANS) as Plan[]).map((id) => {
    const p = PLANS[id]
    const margin = planMargin(p)
    return {
      plan: id,
      credits: p.credits,
      headroom: maxCreditsFor(p) - p.credits,
      standingUsd: +planStandingUsd(p).toFixed(2),
      cogsUsd: +planCogsUsd(p).toFixed(2),
      revenueUsd: +planRevenueUsd(p).toFixed(2),
      margin: margin === null ? null : +(margin * 100).toFixed(1),
      error: planBudgetError(p),
    }
  })
