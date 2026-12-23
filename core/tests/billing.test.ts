import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CREDIT_PACKS, FREE_WELCOME_CREDITS, PLANS, packOf, type Plan } from '../src/plans'
import {
  CONTAINER_USD_PER_MIN, CREDIT_USD, FREE_WELCOME_CEILING_USD, rawCreditsForTokens, runCredits, tierFor, welcomeBudgetError, DEFAULT_MODEL_RATES, dataApiCostUsd, dataApiExceeded, dataApiPeriod, planStandingUsd, FALLBACK_RATE, TIER_MARGIN, creditPeriod, effectivePlan,
  budgetReport, containerCostUsd, creditsForContainer, creditsForTokens,
  maxCreditsFor, maxPackCreditsFor, packBudgetError, packMargin, packReport,
  CREDIT_COST_USD, MAX_MARGIN, MIN_MARGIN, SERVICE_MARGIN, dataApiOverageCredits, packCogsUsd,
  planBudgetError, planMargin, rateFor, storageOverageCredits, STORAGE_MONTH_DAYS, tokenCostUsd, USAGE_PRICES, usd, walletSpend,
} from '../src/billing'

const planIds = Object.keys(PLANS) as Plan[]

describe('usage past the plan', () => {
  test('credits read as the money they are', () => {
    expect([600, 7, 0, 30, 2050, 100_000, -5].map(usd)).toEqual(['$6', '$0.07', '$0', '$0.30', '$20.50', '$1,000', '-$0.05'])
  })

  test('the published prices are what the meter charges', () => {
    const none = { requests: 0, rowsRead: 0, rowsWritten: 0 }
    const m = 1_000_000
    expect(dataApiOverageCredits({ ...none, requests: 100 * m }, none)).toBe(Math.round(USAGE_PRICES.requestsPerM * 100 * 100))
    expect(dataApiOverageCredits({ ...none, rowsWritten: 100 * m }, none)).toBe(Math.round(USAGE_PRICES.rowsWrittenPerM * 100 * 100))
    expect(dataApiOverageCredits({ ...none, rowsRead: 100_000 * m }, none)).toBe(Math.round(USAGE_PRICES.rowsReadPerB * 100 * 100))
    expect(storageOverageCredits(100 * 1024 * STORAGE_MONTH_DAYS)).toBe(Math.round(USAGE_PRICES.storageGbMonth * 100 * 100))
  })

  test('the plan copy says what the plan table says', () => {
    expect(PLANS.free.features[0]).toBe(`${usd(PLANS.free.credits)} of usage a month, plus ${usd(FREE_WELCOME_CREDITS)} once to build your first app`)
    expect(PLANS.pro.features[0]).toBe(`${usd(PLANS.pro.credits)} of usage included every month`)
  })
})

describe('monthly credit periods stay anchored through short months', () => {
  test('Jan 31 clamps to February and returns to March 31 without drift', () => {
    const anchor = '2026-01-31T10:15:30Z'
    const feb = creditPeriod(anchor, new Date('2026-03-15T00:00:00Z'))
    expect(feb.start.toISOString()).toBe('2026-02-28T10:15:30.000Z')
    expect(feb.end.toISOString()).toBe('2026-03-31T10:15:30.000Z')
    expect(creditPeriod(anchor, new Date('2026-03-31T10:15:30Z')).start.toISOString()).toBe('2026-03-31T10:15:30.000Z')
  })
  test('yearly subscribers still get monthly windows, including leap days', () => {
    const p = creditPeriod('2028-01-31T00:00:00Z', new Date('2028-02-29T00:00:00Z'))
    expect(p.start.toISOString()).toBe('2028-02-29T00:00:00.000Z')
    expect(p.end.toISOString()).toBe('2028-03-31T00:00:00.000Z')
  })
  test('expired Stripe rights downgrade while manually assigned plans stay intact', () => {
    const now = new Date('2026-10-22T00:00:00Z')
    expect(effectivePlan({ plan: 'pro', stripe_subscription_id: 'sub_x', stripe_paid_until: now }, now)).toBe('free')
    expect(effectivePlan({ plan: 'business' }, now)).toBe('business')
  })
})

// ── The guard ──
// This is the test that exists so "will this plan lose money" never has to be remembered. Raise a
// plan's credits past what its price can pay for and CI says so, with the number to use instead.
describe('every plan can afford its own allowance', () => {
  for (const id of planIds) {
    test(`${id}`, () => {
      const error = planBudgetError(PLANS[id])
      const hint = error ? `${error}\n  → credits must be ${maxCreditsFor(PLANS[id])} or fewer` : ''
      expect(hint).toBe('')
    })
  }

  test('paid plans stay inside the margin band, at either billing period, with every credit burned', () => {
    for (const id of planIds) for (const billing of ['monthly', 'yearly'] as const) {
      const margin = planMargin(PLANS[id], billing)
      if (margin === null) continue // free plan: capped in absolute terms instead
      expect(margin).toBeGreaterThanOrEqual(MIN_MARGIN)
      expect(margin).toBeLessThanOrEqual(MAX_MARGIN)
    }
  })

  test('the guard fails a plan that is too dear as well as one that loses money', () => {
    expect(planBudgetError({ ...PLANS.pro, price: 25, yearlyPrice: 20 })).toContain('outside')
    expect(planBudgetError({ ...PLANS.pro, price: 5, yearlyPrice: 4 })).toContain('outside')
    // The monthly price is checked on its own: a fair yearly price must not hide it.
    expect(planBudgetError({ ...PLANS.pro, price: 25 })).toContain('monthly')
  })

  test('the report names the headroom, so raising a plan is a lookup not a guess', () => {
    for (const row of budgetReport()) {
      expect(row.error).toBeNull()
      expect(row.headroom).toBeGreaterThanOrEqual(0)
    }
  })
})

// The same guard for top-ups: a pack is credits sold at a price, and the price has to cover them.
describe('every credit pack can afford its own credits', () => {
  for (const pack of CREDIT_PACKS) {
    test(`${pack.id}`, () => {
      const error = packBudgetError(pack)
      const hint = error ? `${error}\n  → credits must be ${maxPackCreditsFor(pack)} or fewer` : ''
      expect(hint).toBe('')
      expect(packMargin(pack)).toBeGreaterThanOrEqual(MIN_MARGIN)
      expect(packMargin(pack)).toBeLessThanOrEqual(MAX_MARGIN)
    })
  }

  test('a credit is one cent in every pack, so the price needs no conversion table', () => {
    for (const pack of CREDIT_PACKS) expect(pack.price / pack.credits).toBeCloseTo(CREDIT_USD, 10)
  })

  test('the markup is the same on every tier, and is what a credit earns over its cost', () => {
    for (const margin of Object.values(TIER_MARGIN)) expect(margin).toBe(SERVICE_MARGIN)
    expect(CREDIT_USD / CREDIT_COST_USD).toBeCloseTo(1.2, 10)
    expect(packCogsUsd(CREDIT_PACKS[0])).toBeCloseTo(CREDIT_PACKS[0].price / 1.2, 10)
  })

  test('the report names the headroom, and an unknown pack is not a pack', () => {
    for (const row of packReport()) expect(row.error).toBeNull()
    expect(packOf('nope')).toBeNull()
    expect(packOf(CREDIT_PACKS[0].id)?.credits).toBe(CREDIT_PACKS[0].credits)
  })
})

// The order the two pots are spent in. Wrong here and either the allowance is skipped (bought
// credits burn while the free monthly ones sit untouched) or the wallet never empties at all.
describe('the allowance is spent before the wallet', () => {
  const included = 100

  test('a charge inside the allowance never touches the wallet', () => {
    expect(walletSpend(40, included, 40)).toBe(0)
    expect(walletSpend(100, included, 60)).toBe(0)
  })

  test('a charge that straddles the allowance splits', () => {
    // 90 already spent, a 30-credit turn: 10 from the allowance, 20 from the wallet.
    expect(walletSpend(120, included, 30)).toBe(20)
  })

  test('once the allowance is gone the wallet pays the whole charge', () => {
    expect(walletSpend(180, included, 30)).toBe(30)
  })

  test('a top-up never pays for turns that happened before it', () => {
    // 5000 spent this period, then a 3-credit turn: the wallet owes 3, not 4903.
    expect(walletSpend(5003, included, 3)).toBe(3)
  })
})

describe('credits track cost, which is the whole point', () => {
  const rate = DEFAULT_MODEL_RATES['claude-sonnet-5']

  test('a small turn and a large turn do not cost the same', () => {
    const small = creditsForTokens({ inTokens: 800, outTokens: 200 }, rate)
    const large = creditsForTokens({ inTokens: 300_000, outTokens: 8_000 }, rate)
    expect(large).toBeGreaterThan(small * 50)
  })

  test('the charge is the provider cost times the tier markup, in credits', () => {
    const usage = { inTokens: 1_000_000, outTokens: 0 }
    const raw = tokenCostUsd(usage, rate)
    expect(raw).toBeCloseTo(rate.inPer1M, 6)
    expect(creditsForTokens(usage, rate)).toBe(Math.ceil((raw * TIER_MARGIN[rate.tier]) / CREDIT_USD))
  })

  test('a metered-but-tiny turn still costs one credit, never zero', () => {
    expect(creditsForTokens({ inTokens: 1, outTokens: 1 }, rate)).toBe(1)
  })
})

describe('GPT Standard API pricing', () => {
  test('the deployed models charge reported cache hits at their own rates', () => {
    for (const [model, expected] of [
      ['gpt-6-luna', 0.008], ['gpt-6.1-sol', 0.14], ['gpt-6-astra', 0.8],
    ] as const) {
      const rate = rateFor(model)
      expect(rate).not.toBe(FALLBACK_RATE)
      // 10k uncached input + 200k cached input + 10k output, all within short context.
      expect(tokenCostUsd({ inTokens: 210_000, cachedTokens: 200_000, outTokens: 10_000 }, rate)).toBeCloseTo(expected, 8)
    }
  })

  test('missing cache usage gets no discount, and cache hits cannot exceed input', () => {
    const rate = rateFor('gpt-6-astra')
    expect(tokenCostUsd({ inTokens: 100_000, outTokens: 0 }, rate)).toBe(1)
    expect(tokenCostUsd({ inTokens: 100_000, cachedTokens: 200_000, outTokens: 0 }, rate)).toBe(0.1)
  })

  test('long context reprices all input, cached input and output only above 272k', () => {
    const rate = rateFor('gpt-6.1-sol')
    expect(tokenCostUsd({ inTokens: 272_000, cachedTokens: 200_000, outTokens: 1000 }, rate)).toBeCloseTo(0.174, 8)
    expect(tokenCostUsd({ inTokens: 272_001, cachedTokens: 200_000, outTokens: 1000 }, rate)).toBeCloseTo(0.343004, 8)
  })

  test('the reported game-edit turn costs 403 credits including its container', () => {
    // Anonymized measured requests from the 2026-10-30 mobile game edit. Price each request
    // individually: rounding an aggregate hides the debit that the customer actually receives.
    const requests = [
      [44801,115,0], [51411,870,44800], [3647,68,0], [3811,78,3584],
      [4303,116,3712], [9492,182,4224], [24888,331,9472], [31846,111,24704],
      [34261,3145,31744], [37408,1074,34176], [41470,1762,37248], [43422,246,41344],
      [43844,1011,43264], [45737,173,43648], [46656,184,45568], [46811,780,46464],
      [48080,68,46720], [48276,71,48000], [48372,80,48256], [48530,624,48256],
    ].map(([inTokens, outTokens, cachedTokens]) => ({ inTokens, outTokens, cachedTokens }))
    const rate = rateFor('gpt-6-astra')
    // What the container was charged at the time, at the standard-1 rate; see the test below.
    const container = 2
    // The markup on the advanced tier at the time; it is SERVICE_MARGIN now.
    const margin = 1.8
    const previous = requests.reduce((n, u) => n + creditsForTokens(u, FALLBACK_RATE, { margin }), container)
    const corrected = requests.reduce((n, u) => n + creditsForTokens(u, rate, { margin }), container)
    expect(previous).toBe(2070)
    expect(corrected).toBe(403)
    expect(requests.reduce((n, u) => n + tokenCostUsd(u, rate), 0)).toBeCloseTo(2.178454, 8)
  })
})

describe('containers are priced as the instance the sandbox runs', () => {
  test('sandbox/wrangler.jsonc runs standard-2, which CONTAINER_USD_PER_MIN prices', () => {
    // Change the instance type and this fails: re-price CONTAINER_USD_PER_MIN, then update here.
    const wrangler = readFileSync(join(import.meta.dir, '../../sandbox/wrangler.jsonc'), 'utf8')
    expect(wrangler.match(/"instance_type":\s*"([^"]+)"/)?.[1]).toBe('standard-2')
    // 6 GiB and 12 GB provisioned, 1 vCPU busy: per-second Containers rates, by the minute.
    expect(CONTAINER_USD_PER_MIN).toBeCloseTo((6 * 0.0000025 + 12 * 0.00000007 + 0.00002) * 60, 4)
  })

  test('the 2026-10-30 turn pays 2 credits for its container', () => {
    expect(creditsForContainer(400.866)).toBe(2)
  })
})

describe('the data API allowance is a standing cost every plan pays for', () => {
  test('a full month of every allowance is in its plan standing cost', () => {
    for (const id of planIds) {
      const p = PLANS[id]
      expect(planStandingUsd(p)).toBeGreaterThanOrEqual(dataApiCostUsd(p.dataApi))
      expect(dataApiCostUsd(p.dataApi)).toBeGreaterThan(0)
    }
  })

  test('rows written are what the cost is made of, at a dollar a million', () => {
    expect(dataApiCostUsd({ requests: 0, rowsRead: 0, rowsWritten: 1_000_000 })).toBe(1)
    expect(dataApiCostUsd({ requests: 1_000_000, rowsRead: 1_000_000, rowsWritten: 0 })).toBeCloseTo(0.751, 6)
  })

  test('paid plans allow more than free, in every unit', () => {
    for (const k of ['requests', 'rowsRead', 'rowsWritten'] as const) {
      expect(PLANS.pro.dataApi[k]).toBeGreaterThan(PLANS.free.dataApi[k])
      expect(PLANS.business.dataApi[k]).toBeGreaterThan(PLANS.pro.dataApi[k])
    }
  })

  test('names the first unit used up, and nothing while there is room', () => {
    const allowed = { requests: 10, rowsRead: 100, rowsWritten: 5 }
    expect(dataApiExceeded({ requests: 9, rowsRead: 99, rowsWritten: 4 }, allowed)).toBeNull()
    expect(dataApiExceeded({ requests: 1, rowsRead: 1, rowsWritten: 5 }, allowed)).toBe('rowsWritten')
    expect(dataApiExceeded({ requests: 10, rowsRead: 100, rowsWritten: 0 }, allowed)).toBe('requests')
  })

  test('past the allowance, only the excess is billed, at cost plus the markup', () => {
    const allowed = { requests: 1_000_000, rowsRead: 1_000_000, rowsWritten: 1_000_000 }
    expect(dataApiOverageCredits(allowed, allowed)).toBe(0)
    // A million extra writes cost $1.00: 120 credits. Unused requests do not offset them.
    expect(dataApiOverageCredits({ requests: 0, rowsRead: 0, rowsWritten: 2_000_000 }, allowed)).toBe(120)
    expect(dataApiOverageCredits({ requests: 1_000_001, rowsRead: 0, rowsWritten: 0 }, allowed)).toBe(1)
  })

  test('counts by calendar month in UTC', () => {
    expect(dataApiPeriod(new Date('2026-12-31T23:59:59Z'))).toBe('2026-12')
    expect(dataApiPeriod(new Date('2027-01-01T00:00:00Z'))).toBe('2027-01')
  })
})

describe('a free account can build something and cannot cost much', () => {
  test('the welcome credits fit their one-time ceiling', () => {
    expect(welcomeBudgetError()).toBeNull()
    expect(FREE_WELCOME_CREDITS * CREDIT_USD).toBeLessThanOrEqual(FREE_WELCOME_CEILING_USD)
    expect(welcomeBudgetError(FREE_WELCOME_CEILING_USD / CREDIT_USD + 1)).not.toBeNull()
  })

  test('free stops below the advanced tier; paid plans reach it', () => {
    expect(PLANS.free.maxTier).not.toBe('advanced')
    expect(PLANS.pro.maxTier).toBe('advanced')
    expect(PLANS.business.maxTier).toBe('advanced')
  })

  test('with its first month, a free account can afford a whole first build on the standard tier', () => {
    // The 2026-10-30 turn (20 requests, heavy caching) priced on the standard model, rounded per run.
    const requests = [
      [44801,115,0], [51411,870,44800], [3647,68,0], [3811,78,3584],
      [4303,116,3712], [9492,182,4224], [24888,331,9472], [31846,111,24704],
      [34261,3145,31744], [37408,1074,34176], [41470,1762,37248], [43422,246,41344],
      [43844,1011,43264], [45737,173,43648], [46656,184,45568], [46811,780,46464],
      [48080,68,46720], [48276,71,48000], [48372,80,48256], [48530,624,48256],
    ].map(([inTokens, outTokens, cachedTokens]) => ({ inTokens, outTokens, cachedTokens }))
    const raw = requests.reduce((n, u) => n + rawCreditsForTokens(u, rateFor('gpt-6.1-sol')), 0)
    // About 46 credits; the first month has 100.
    expect(Math.ceil(raw)).toBeLessThan(PLANS.free.credits + FREE_WELCOME_CREDITS)
    expect(Math.ceil(raw)).toBeGreaterThan(PLANS.free.credits)
  })
})

describe('model tiers by plan', () => {
  const all = ['fast', 'standard', 'advanced'] as const

  test('a request above the plan runs on the best tier below it', () => {
    expect(tierFor('advanced', 'standard', all, 'standard')).toBe('standard')
    expect(tierFor('fast', 'standard', all, 'standard')).toBe('fast')
    expect(tierFor('advanced', 'advanced', all, 'standard')).toBe('advanced')
  })

  test('an advanced platform default becomes standard for free, and stays for paid', () => {
    expect(tierFor(undefined, 'standard', all, 'advanced')).toBe('standard')
    expect(tierFor(undefined, 'advanced', all, 'advanced')).toBe('advanced')
  })

  test('a tier that is not configured is never chosen', () => {
    expect(tierFor('standard', 'standard', ['fast', 'advanced'], 'advanced')).toBe('fast')
  })

  test('when only tiers above the plan exist, the cheapest of them, so free still works', () => {
    expect(tierFor(undefined, 'standard', ['advanced'], 'advanced')).toBe('advanced')
    expect(tierFor(undefined, 'standard', [], 'standard')).toBeNull()
  })
})

describe('a run is rounded up once', () => {
  test('the charges of a run add up to its total rounded up, never less', () => {
    const raws = [0.4, 0.05, 1.3, 0.25, 0.0001, 2.9]
    let raw = 0, charged = 0
    for (const r of raws) {
      const step = runCredits(raw, charged, r)
      expect(step).toBeGreaterThanOrEqual(0)
      raw += r
      charged += step
      expect(charged).toBe(Math.ceil(raw - 1e-9))
      expect(charged).toBeGreaterThanOrEqual(raw - 1e-9)
    }
  })

  test('a run that costs anything costs at least one credit', () => {
    expect(runCredits(0, 0, 0.0001)).toBe(1)
  })

  test('floating point does not add a credit', () => {
    expect(runCredits(0.1 + 0.2, 1, 0.7)).toBe(0)
  })

  test('a cheap model is charged for its tokens, not for rounding', () => {
    // Twenty requests on the fast tier, each a fraction of a credit.
    const u = { inTokens: 40_000, outTokens: 500, cachedTokens: 36_000 }
    const rate = rateFor('gpt-6-luna')
    const perRequest = 20 * creditsForTokens(u, rate)
    const perRun = Math.ceil(20 * rawCreditsForTokens(u, rate))
    expect(perRequest).toBe(20)
    expect(perRun).toBe(3)
  })
})

describe('BYOK', () => {
  const rate = DEFAULT_MODEL_RATES['claude-sonnet-5']

  test('costs no credits, because the user already paid the provider', () => {
    expect(creditsForTokens({ inTokens: 500_000, outTokens: 20_000 }, rate, { byok: true })).toBe(0)
  })

  test('does not extend to container time, which is still ours', () => {
    expect(creditsForContainer(180)).toBeGreaterThan(0)
    expect(containerCostUsd(60)).toBeGreaterThan(0)
  })
})

describe('an unconfigured model', () => {
  test('is priced as the most expensive tier, never the cheapest', () => {
    const unknown = rateFor('some-model-nobody-added')
    expect(unknown).toEqual(FALLBACK_RATE)
    const cheapest = Math.min(...Object.values(DEFAULT_MODEL_RATES).map((r) => r.inPer1M))
    expect(unknown.inPer1M).toBeGreaterThan(cheapest)
  })

  test('a configured model uses its own rate', () => {
    expect(rateFor('claude-haiku-4-5-20251001').tier).toBe('fast')
  })

  test('an admin-supplied table overrides the defaults', () => {
    const table = { 'house-model': { tier: 'fast' as const, inPer1M: 0.2, outPer1M: 0.4 } }
    expect(rateFor('house-model', table).inPer1M).toBe(0.2)
    expect(rateFor('claude-opus-5', table)).toEqual(FALLBACK_RATE) // not in the admin's table
  })
})

describe('storage past the included amount', () => {
  test('one extra GB for a month costs what the pricing page says', () => {
    expect(storageOverageCredits(1024 * STORAGE_MONTH_DAYS)).toBe(Math.round(USAGE_PRICES.storageGbMonth / CREDIT_USD))
    expect(storageOverageCredits(0)).toBe(0)
    expect(storageOverageCredits(-5)).toBe(0)
  })
})
