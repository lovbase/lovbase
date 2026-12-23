import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  AccountsService, RatesService, CreditsService, CryptoService, InterestService, LlmService, SettingsService, RefundsService, svc,
  type PlatformLlm, type TierLlm, type WorkspaceId,
} from '@lovbase/api'
import { TIERS, type Tier } from '@lovbase/core/billing'
import { requireAdmin } from './_ctx'

const workspaceId = z.string().min(1).transform((id) => id as WorkspaceId)

type CatalogPrice = { inPer1M: number; outPer1M: number; cachedInPer1M?: number }

export const adminRefunds = createServerFn().handler(async () => {
  await requireAdmin()
  return (await svc(RefundsService)).overview()
})

export const adminRetryRefund = createServerFn({ method: 'POST' })
  .validator(z.object({ actionKey: z.string().min(1).max(255), reason: z.string().trim().min(1).max(500), confirmed: z.literal(true) }))
  .handler(async ({ data }) => {
    const { user } = await requireAdmin()
    await (await svc(RefundsService)).retryReviewed(data.actionKey, user.email, data.reason)
    return { ok: true }
  })

export const adminForgiveRefundDebt = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId, amount: z.number().int().positive(), key: z.string().uuid(), reason: z.string().trim().min(1).max(500), confirmed: z.literal(true) }))
  .handler(async ({ data }) => {
    const { user } = await requireAdmin()
    await (await svc(RefundsService)).forgiveDebt(data.workspaceId, data.amount, data.key, user.email, data.reason)
    return { ok: true }
  })

export const adminOverview = createServerFn().handler(async () => {
  const { user } = await requireAdmin()
  const llmSvc = await svc(LlmService)
  const credits = await svc(CreditsService)
  const [accounts, llm, effective, stats, top] = await Promise.all([
    svc(AccountsService).then((s) => s.list()),
    svc(SettingsService).then((s) => s.get<PlatformLlm>('llm')),
    llmSvc.platformConfig(),
    credits.platformStats(),
    credits.topConsumers(30, 50),
  ])
  const models = [...new Set([
    ...Object.values(llm?.tiers ?? {}).map(tier => tier?.model), llm?.model, effective?.model,
  ].filter((model): model is string => !!model))]
  const rates = await svc(RatesService)
  const rateDiagnostics = await Promise.all(models.map(async model => ({ model, ...(await rates.pricerFor(model)).pricing })))
  return {
    user, accounts, stats, top, rateDiagnostics, rateTable: (await rates.config()).models, margins: await rates.margins(),
    llm: {
      baseUrl: llm?.baseUrl ?? '',
      hasKey: !!llm?.apiKeyEnc,
      key: await llmSvc.savedKey(llm?.baseUrl).then(({ state, hint }) => ({ state, hint })),
      // The legacy single `model` reads as the standard tier so an existing setup shows up here.
      tiers: Object.fromEntries(TIERS.map((t) => [t, llm?.tiers?.[t]?.model ?? (t === 'standard' ? llm?.model ?? '' : '')])) as Record<Tier, string>,
      // Saved before the list existed: the tier models are the list.
      models: llm?.models ?? [...new Set([...Object.values(llm?.tiers ?? {}).map((t) => t?.model), llm?.model].filter((m): m is string => !!m))],
      defaultTier: llm?.defaultTier ?? 'standard',
      effective: llmSvc.describe(effective), fromEnv: !!effective && !llm,
    },
  }
})

/**
 * Who reached for a paid thing while payments are off.
 *
 * Both halves matter and say different things: the roll-up is what the pricing decision is made
 * on, counted in people rather than clicks, and the list is who to go and talk to.
 */
export const adminInterest = createServerFn().handler(async () => {
  await requireAdmin()
  const interest = await svc(InterestService)
  return { summary: await interest.summary(), recent: await interest.recent(100) }
})

/** One workspace's use over the last month, for the row an admin opens. */
export const adminUsage = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId }))
  .handler(async ({ data }) => {
    await requireAdmin()
    return (await svc(CreditsService)).usageOf(data.workspaceId, 30)
  })

export const adminSetPlan = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId, plan: z.enum(['free', 'pro', 'business']) }))
  .handler(async ({ data }) => {
    await requireAdmin()
    await (await svc(CreditsService)).setPlan(data.workspaceId, data.plan, { resetPeriod: true })
    return { ok: true }
  })

/**
 * Admin: put credits in a workspace's wallet, or take them back with a negative amount. Wallet credits
 * outlive the billing period — see CreditsService — so this is a grant, not a bump to this month.
 */
export const adminGrantCredits = createServerFn({ method: 'POST' })
  .validator(z.object({
    workspaceId, amount: z.number().int().refine((n) => n !== 0, 'The amount has to be a non-zero integer'), note: z.string().optional(),
  }))
  .handler(async ({ data }) => {
    const { user: me } = await requireAdmin()
    // Who did it is the half of a grant that a ledger row cannot reconstruct later.
    await (await svc(CreditsService)).grant(data.workspaceId, data.amount, {
      source: 'admin', note: `${(data.note ?? '').slice(0, 160)} · ${me.email}`.trim(),
    })
    return { ok: true }
  })

export const adminSetAdmin = createServerFn({ method: 'POST' })
  .validator((d: { userId: string; isAdmin: boolean }) => d)
  .handler(async ({ data }) => {
    const { user: me } = await requireAdmin()
    if (data.userId === me.id && !data.isAdmin) throw new Error('You cannot remove your own admin role')
    await (await svc(AccountsService)).setAdmin(data.userId, data.isAdmin)
    return { ok: true }
  })

export const adminSaveLlm = createServerFn({ method: 'POST' })
  .validator((d: { baseUrl: string; apiKey: string; models: string[]; tiers: Record<string, string>; defaultTier: Tier; prices?: Record<string, CatalogPrice> }) => {
    const baseUrl = d.baseUrl.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('The baseURL has to start with http(s)://')
    const tiers = Object.fromEntries(TIERS.map((t) => [t, (d.tiers[t] ?? '').trim()]).filter(([, m]) => m)) as Record<string, string>
    if (!Object.keys(tiers).length) throw new Error('At least one tier needs a model name')
    const defaultTier = tiers[d.defaultTier] ? d.defaultTier : (TIERS.find((t) => tiers[t]) as Tier)
    // A tier's model is always on the list, so the picker can show it next time.
    const models = [...new Set([...d.models, ...Object.values(tiers)].map((m) => m.trim()).filter(Boolean))].slice(0, 200)
    return { baseUrl, apiKey: d.apiKey.trim(), models, tiers, defaultTier, prices: d.prices ?? {} }
  })
  .handler(async ({ data }) => {
    await requireAdmin()
    const settings = await svc(SettingsService)
    const prev = await settings.get<PlatformLlm>('llm')
    const apiKeyEnc = data.apiKey ? await (await svc(CryptoService)).encrypt(data.apiKey) : prev?.apiKeyEnc ?? null
    const tiers = Object.fromEntries(
      Object.entries(data.tiers).map(([t, model]) => [t, { model } satisfies TierLlm]),
    ) as PlatformLlm['tiers']
    // `model` is dropped: writing the tier map is what retires the legacy single-model shape.
    await settings.set('llm', { baseUrl: data.baseUrl, apiKeyEnc, models: data.models, tiers, defaultTier: data.defaultTier } satisfies PlatformLlm)
    // A tier model the catalog priced gets that price in the billing table, so it is not charged at
    // the fallback rate. Models already in the table keep any long-context terms they had.
    const priced = Object.entries(data.tiers).filter(([, m]) => {
      const p = data.prices[m]
      return p && Number.isFinite(p.inPer1M) && Number.isFinite(p.outPer1M)
    })
    if (priced.length) {
      const rates = await svc(RatesService)
      const config = await rates.config()
      const table = { ...config.models }
      for (const [tier, model] of priced) {
        const p = data.prices[model]
        table[model] = { ...table[model], tier: tier as Tier, inPer1M: p.inPer1M, outPer1M: p.outPer1M, cachedInPer1M: p.cachedInPer1M }
      }
      await rates.save({ ...config, models: table })
    }
    return { ok: true }
  })

/**
 * Admin: the markup per tier — credits charged are list price × this. Never below 1: under that,
 * every turn on the tier loses money before retries and failed requests are counted.
 */
export const adminSaveMargins = createServerFn({ method: 'POST' })
  .validator(z.object({ fast: z.number().min(1).max(10), standard: z.number().min(1).max(10), advanced: z.number().min(1).max(10) }))
  .handler(async ({ data }) => {
    await requireAdmin()
    const rates = await svc(RatesService)
    await rates.save({ ...(await rates.config()), margin: data })
    return { ok: true }
  })

const endpoint = {
  baseUrl: z.string().trim().transform((s) => s.replace(/\/+$/, '')).pipe(z.string().regex(/^https?:\/\//, 'The baseURL has to start with http(s)://')),
  /** Empty means the saved key. */
  apiKey: z.string().trim().max(500),
}

/** Admin: fetch the endpoint's model list with the key in the form, before anything is saved. */
export const adminListModels = createServerFn({ method: 'POST' })
  .validator(z.object(endpoint))
  .handler(async ({ data }) => {
    await requireAdmin()
    return (await svc(LlmService)).catalog(data.baseUrl, data.apiKey)
  })

/** Admin: one tiny completion per tier model, with the endpoint and key in the form. */
export const adminTestLlm = createServerFn({ method: 'POST' })
  .validator(z.object({ ...endpoint, models: z.array(z.string().trim().min(1).max(200)).min(1).max(TIERS.length) }))
  .handler(async ({ data }) => {
    await requireAdmin()
    return (await svc(LlmService)).ping(data.baseUrl, data.apiKey, data.models)
  })

export const adminClearLlm =createServerFn({ method: 'POST' }).handler(async () => {
  await requireAdmin()
  await (await svc(SettingsService)).delete('llm')
  return { ok: true }
})
