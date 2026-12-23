// Single source of truth for plans, prices and credit costs.
// Read by the pricing page, the sidebar, the admin console and the server-side meter.

import type { Tier } from './billing'

export type Plan = 'free' | 'pro' | 'business'

/** One month of database work by an account's apps. See `dataApiCostUsd` in core/src/billing.ts. */
export type DataApiAllowance = {
  /** Calls to the data API (each one is a Worker request and a Durable Object request). */
  requests: number
  /** SQLite rows scanned, as the database counts them: a query without an index reads the table. */
  rowsRead: number
  /** SQLite rows written, indexes included. */
  rowsWritten: number
}

export type PlanSpec = {
  id: Plan
  name: string
  tagline: string
  /** USD per month, billed monthly. */
  price: number
  /** USD per month when billed yearly (per month equivalent). */
  yearlyPrice: number
  /**
   * Credits granted at the start of each billing period. A credit is a fixed amount of real spend
   * (see core/src/billing.ts), not a number of messages — a cheap turn costs a few, a ten-step one
   * over a large file costs many. Raising this past what the price can pay for fails the budget test.
   */
  credits: number
  /** Null: as many as they like. An idle project costs its storage, which is counted on its own. */
  projects: number | null
  storageMb: number
  /**
   * How many apps may stay published at once. Null: as many as they like, their files counting
   * towards storage. Free is capped to keep throwaway public pages in check.
   */
  publishedApps: number | null
  /**
   * What the account's apps may ask of their databases each month, through the public data API
   * (generated apps, share links, template endpoints, anything holding a workspace token).
   * Standing cost: visitors spend it, not the owner, and credits never reach it — so it needs its
   * own ceiling or the plan has no worst case. Past it, calls draw on the owner's credits at cost
   * plus the usual markup (`dataApiOverageCredits`), so a busy month never switches a business
   * off; they are refused only when the credits have run out too.
   */
  dataApi: DataApiAllowance
  exports: boolean
  priority: boolean
  /**
   * The most expensive model tier the plan may run on platform models. A request for a higher tier
   * runs on this one instead. Free stops below `advanced`: one advanced turn can cost more than a
   * free month's credits, which is a bad first experience and a cost the plan cannot carry.
   */
  maxTier: Tier
  /**
   * Sign-in accounts per project for its published apps (null: no limit). Paid plans are not priced
   * per seat, so they have no limit; Free has enough to try it with a colleague or two.
   */
  appMembers: number | null
  /** Bring your own model endpoint and key. Paid plans only. */
  byok: boolean
  /** Choose the published subdomain instead of taking the app id. Paid plans only. */
  customSubdomain: boolean
  /**
   * Source copy, in English. The pricing page looks each line up as `plan.<id>.tagline` and
   * `plan.<id>.feature.<n>` for other locales, so reordering a feature list re-keys its translations.
   */
  features: string[]
  /** Shown with a highlight on the pricing page. */
  featured?: boolean
}

export const PLANS: Record<Plan, PlanSpec> = {
  free: {
    id: 'free',
    name: 'Free',
    tagline: 'Get your first system working',
    price: 0,
    yearlyPrice: 0,
    credits: 30,
    projects: 10,
    storageMb: 200,
    publishedApps: 1,
    dataApi: { requests: 50_000, rowsRead: 20_000_000, rowsWritten: 50_000 },
    exports: false, priority: false,
    maxTier: 'standard',
    appMembers: 3,
    byok: false,
    customSubdomain: false,
    features: [
      '30 credits a month, plus 70 once to build your first app',
      '1 live app, 3 team sign-ins',
      'Import a CSV or Google Sheet',
      'Undo a change that went wrong',
      '10 projects, 200 MB of data',
      'Top up any time, no subscription needed',
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    tagline: 'For a team that runs on it every day',
    price: 9,
    yearlyPrice: 8,
    credits: 600,
    projects: null,
    storageMb: 5000,
    publishedApps: null,
    dataApi: { requests: 500_000, rowsRead: 100_000_000, rowsWritten: 200_000 },
    exports: true, priority: true,
    maxTier: 'advanced',
    appMembers: null,
    byok: true,
    customSubdomain: true,
    featured: true,
    features: [
      '600 credits a month',
      'The whole team signs in, never priced per seat',
      'Unlimited projects and live apps',
      '5 GB of data and 500K requests, then pay as you go',
      'Web addresses you choose',
      'Download your database and source code any time',
      'The most capable AI models, or bring your own key',
      'Priority building queue',
    ],
  },
  business: {
    id: 'business',
    name: 'Business',
    tagline: 'For several teams or busier apps',
    price: 39,
    yearlyPrice: 35,
    credits: 2500,
    projects: null,
    storageMb: 20000,
    publishedApps: null,
    dataApi: { requests: 2_000_000, rowsRead: 1_000_000_000, rowsWritten: 1_000_000 },
    exports: true, priority: true,
    maxTier: 'advanced',
    appMembers: null,
    byok: true,
    customSubdomain: true,
    features: [
      '2,500 credits a month',
      'Everything in Pro',
      '20 GB of data included',
      'Four times the included app traffic',
      'Dedicated support',
    ],
  },
}

export const PLAN_IDS: Plan[] = ['free', 'pro', 'business']

/**
 * What is on sale: one free plan, and one paid plan whose use past the included amounts is metered.
 * Business is no longer offered, since metering does what a bigger plan was for. It stays in the
 * table for accounts that were given it by hand.
 */
export const OFFERED_PLANS: Plan[] = ['free', 'pro']

/**
 * Credits a free account receives once, the first time it is used: enough for a first app to be
 * built and then changed a few times, which 30 a month on its own is not. Spent after the month's
 * allowance and never expires, like any gift. An acquisition cost, capped by
 * `FREE_WELCOME_CEILING_USD` in core/src/billing.ts and, across all accounts, by the monthly free
 * budget (`FREE_MONTHLY_BUDGET_USD`).
 */
export const FREE_WELCOME_CREDITS = 70
export const planOf = (p?: string | null): PlanSpec => PLANS[(p as Plan) ?? 'free'] ?? PLANS.free

// ── Credits ──
// A credit is a fixed amount of underlying cost, and what a turn costs is measured rather than
// declared — see core/src/billing.ts. These kinds are what the ledger groups by, not a price list.
export const CREDIT_KINDS = ['message', 'build_app', 'composio', 'data_api', 'storage'] as const
export type CreditKind = (typeof CREDIT_KINDS)[number]

// ── Top-ups ──
// A plan's allowance is what the subscription buys every month; a pack is what someone buys when
// that runs out in week three. Bought credits sit in a wallet that the meter only reaches once the
// month's allowance is gone, and they do not expire with the period — see CreditsService.
// Every pack sells a credit for the same cent (`CREDIT_USD`): the size is about how often you want to
// pay, not a discount to chase. Nothing here needs a subscription.

export type CreditPack = {
  id: 'small' | 'medium' | 'large'
  /** Credits handed over, once. */
  credits: number
  /** USD, one-off. Must clear `packBudgetError` in core/src/billing.ts. */
  price: number
}

export const CREDIT_PACKS: CreditPack[] = [
  { id: 'small', credits: 1000, price: 10 },
  { id: 'medium', credits: 2500, price: 25 },
  { id: 'large', credits: 10_000, price: 100 },
]

export const packOf = (id?: string | null): CreditPack | null => CREDIT_PACKS.find((p) => p.id === id) ?? null

export const CREDIT_LABEL: Record<CreditKind, string> = {
  message: 'Chat',
  build_app: 'Generate interface',
  composio: 'Composio usage',
  data_api: 'App traffic past the allowance',
  storage: 'Storage past the allowance',
}
